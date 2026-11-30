import Darwin
import Foundation
import os

// The stdio protocol between the helper and Aftermath's server.
//
// Framing (both directions): `u32 BE length` + `u8 kind` + body, the length counting the kind byte
// and the body.
// - kind 1: one UTF-8 JSON object.
// - kind 2 (helper → server only): one H.264 access unit: `u8 flags` (bit 0: keyframe), `u64 BE`
//   timestamp in microseconds since the helper started, then the access unit in AVCC form (each
//   NAL unit prefixed by its 4-byte big-endian length), described by the latest `config`.
//
// Out (JSON):
//   {type:"hello", xcode, screen:{w, h, scale}}   w/h in points of the portrait screen
//   {type:"config", avcC}                         base64 AVCDecoderConfigurationRecord; sent
//                                                 before the first unit and whenever it changes
//   {type:"hello", …, input, orientation, callbacks}   input: HID connected; orientation: as
//                                                 below; callbacks: "screen" | "legacy" (which
//                                                 CoreSimulator frame callback path runs)
//   {type:"error", reason, detail}                reason: unsupported-xcode | not-booted |
//                                                 no-display | protocol; the helper exits after it
//   {type:"rotated", to, ok}                      the answer to every `rotate`
//   {type:"state", paused, callbacksRegistered, orientation}
//                                                 after every pause, resume and rotate. orientation
//                                                 is the one this helper last set (portrait at
//                                                 start; the guest's own is not readable)
// In (JSON):
//   {type:"touch", phase:"down"|"move"|"up", x, y}   points of the HARDWARE portrait screen,
//                                                    whatever the UI orientation (the framebuffer
//                                                    never rotates; the server maps a rotated view)
//   {type:"key", text}                               typed through the hardware keyboard path
//   {type:"button", name:"home"|"lock"|"siri"}
//   {type:"rotate", to:"portrait"|"portrait-upside-down"|"landscape-left"|"landscape-right"}
//   {type:"pause"}                                   frame callbacks unregistered, no units
//   {type:"resume"}                                  callbacks again, a keyframe at once
// Garbage JSON and unknown commands are skipped (stderr). A zero or oversized frame length ends
// the session with `error protocol`, exit 65. End of stdin ends the session: exit 0.

enum Wire {
    static let kindJSON: UInt8 = 1
    static let kindUnit: UInt8 = 2
    static let headerBytes = 4
    static let keyframeFlag: UInt8 = 1
    /// A frame bigger than this from the server is a broken stream, not a command.
    static let maxInboundFrame = 1 << 20
}

/// The one writer of stdout. Frames are written whole, in order, from any thread: each frame is
/// one buffer written under the lock, so frames never interleave, and the ending (`finish`) waits
/// for the frame in flight instead of cutting it.
final class Output: @unchecked Sendable {
    static let shared = Output()
    private let lock = NSLock()
    /// Set by `finish`: no new frame starts once the stream is ending.
    private let closing = OSAllocatedUnfairLock(initialState: false)

    private init() {
        // A closed pipe (the server went away) must end the helper, not kill it with SIGPIPE.
        signal(SIGPIPE, SIG_IGN)
    }

    func json(_ object: [String: Any]) {
        guard let body = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
        write(Output.frame(kind: Wire.kindJSON, prefix: Data(), body: body))
    }

    func unit(keyframe: Bool, timestampUs: UInt64, data: Data) {
        var prefix = Data(capacity: 9)
        prefix.append(keyframe ? Wire.keyframeFlag : 0)
        withUnsafeBytes(of: timestampUs.bigEndian) { prefix.append(contentsOf: $0) }
        write(Output.frame(kind: Wire.kindUnit, prefix: prefix, body: data))
    }

    static func errorObject(_ failure: HelperFailure) -> [String: Any] {
        ["type": "error", "reason": failure.reason.rawValue, "detail": failure.detail]
    }

    private static func frame(kind: UInt8, prefix: Data, body: Data) -> Data {
        let length = UInt32(1 + prefix.count + body.count)
        var frame = Data(capacity: Wire.headerBytes + Int(length))
        withUnsafeBytes(of: length.bigEndian) { frame.append(contentsOf: $0) }
        frame.append(kind)
        frame.append(prefix)
        frame.append(body)
        return frame
    }

    private func write(_ frame: Data) {
        if closing.withLock({ $0 }) { return }
        lock.lock()
        defer { lock.unlock() }
        if closing.withLock({ $0 }) { return }
        if !writeAll(frame, until: nil) {
            // The server closed our stdout: nobody is listening any more.
            _exit(ExitCode.ok)
        }
    }

    /// Ends the stream: no frame starts after this call; the frame being written (if any) is
    /// finished, waiting up to `wait`; then `last` (the `error`) is written within `wait` more.
    /// Returns false when the stream could not end on a frame boundary (the server stopped
    /// reading mid-frame for longer than `wait`: the tail of that frame is lost with the helper).
    /// The lock is kept: nothing writes again before the process exits.
    @discardableResult
    func finish(last: [String: Any]?, wait: TimeInterval) -> Bool {
        closing.withLock { $0 = true }
        guard lock.lock(before: Date().addingTimeInterval(wait)) else { return false }
        guard let last, let body = try? JSONSerialization.data(withJSONObject: last, options: [.sortedKeys]) else { return true }
        // Non-blocking from here, so a reader that never comes back cannot hold the ending.
        let flags = fcntl(STDOUT_FILENO, F_GETFL)
        if flags >= 0 { _ = fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK) }
        return writeAll(Output.frame(kind: Wire.kindJSON, prefix: Data(), body: body), until: Date().addingTimeInterval(wait))
    }

    /// Writes all of `data`; with a deadline, waits for room with poll and gives up at it.
    private func writeAll(_ data: Data, until deadline: Date?) -> Bool {
        data.withUnsafeBytes { raw -> Bool in
            guard var at = raw.baseAddress else { return true }
            var left = raw.count
            while left > 0 {
                let n = Darwin.write(STDOUT_FILENO, at, left)
                if n < 0 {
                    if errno == EINTR { continue }
                    if errno == EAGAIN, let deadline {
                        let ms = Int32(max(0, deadline.timeIntervalSinceNow * 1000))
                        if ms == 0 { return false }
                        var fd = pollfd(fd: STDOUT_FILENO, events: Int16(POLLOUT), revents: 0)
                        _ = poll(&fd, 1, ms)
                        continue
                    }
                    return false
                }
                left -= n
                at = at.advanced(by: n)
            }
            return true
        }
    }
}

enum TouchPhase: String {
    case down, move, up
}

enum Command {
    case touch(TouchPhase, x: Double, y: Double)
    case key(String)
    case button(String)
    case rotate(String)
    case pause
    case resume
    /// A frame that cannot be read: the stream is broken, the session ends with `error protocol`.
    case protocolError(String)
    /// stdin closed: the session is over.
    case end

    static func parse(_ object: [String: Any]) -> Command? {
        switch object["type"] as? String {
        case "touch":
            guard let phase = (object["phase"] as? String).flatMap(TouchPhase.init(rawValue:)),
                  let x = (object["x"] as? NSNumber)?.doubleValue,
                  let y = (object["y"] as? NSNumber)?.doubleValue
            else { return nil }
            return .touch(phase, x: x, y: y)
        case "key":
            return (object["text"] as? String).map(Command.key)
        case "button":
            return (object["name"] as? String).map(Command.button)
        case "rotate":
            return (object["to"] as? String).map(Command.rotate)
        case "pause":
            return .pause
        case "resume":
            return .resume
        default:
            return nil
        }
    }
}

/// Reads framed commands from stdin on its own thread and hands each to `handler`, in order.
final class Input: @unchecked Sendable {
    private let handler: @Sendable (Command) -> Void

    init(handler: @escaping @Sendable (Command) -> Void) {
        self.handler = handler
    }

    func start() {
        let thread = Thread { [self] in run() }
        thread.name = "aftermath.device-helper.stdin"
        thread.start()
    }

    private func run() {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            let n = chunk.withUnsafeMutableBytes { Darwin.read(STDIN_FILENO, $0.baseAddress, $0.count) }
            if n < 0, errno == EINTR { continue }
            if n <= 0 { break }
            buffer.append(contentsOf: chunk[0 ..< n])
            while buffer.count >= Wire.headerBytes {
                let length = buffer.prefix(Wire.headerBytes).reduce(0) { ($0 << 8) | Int($1) }
                guard length > 0, length <= Wire.maxInboundFrame else {
                    handler(.protocolError("inbound frame length \(length)"))
                    return
                }
                guard buffer.count >= Wire.headerBytes + length else { break }
                let frame = buffer.subdata(in: buffer.startIndex + Wire.headerBytes ..< buffer.startIndex + Wire.headerBytes + length)
                buffer.removeSubrange(buffer.startIndex ..< buffer.startIndex + Wire.headerBytes + length)
                guard frame.first == Wire.kindJSON,
                      let object = try? JSONSerialization.jsonObject(with: frame.dropFirst()) as? [String: Any],
                      let command = Command.parse(object)
                else {
                    FileHandle.standardError.write(Data("device-helper: ignored an unreadable command\n".utf8))
                    continue
                }
                handler(command)
            }
        }
        handler(.end)
    }
}
