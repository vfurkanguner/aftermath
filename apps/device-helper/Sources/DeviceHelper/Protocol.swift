import Darwin
import Foundation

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

/// The one writer of stdout. Frames are written whole, in order, from any thread.
final class Output: @unchecked Sendable {
    static let shared = Output()
    private let lock = NSLock()

    private init() {
        // A closed pipe (the server went away) must end the helper, not kill it with SIGPIPE.
        signal(SIGPIPE, SIG_IGN)
    }

    func json(_ object: [String: Any]) {
        guard let body = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
        write(kind: Wire.kindJSON, prefix: Data(), body: body)
    }

    func unit(keyframe: Bool, timestampUs: UInt64, data: Data) {
        var prefix = Data(capacity: 9)
        prefix.append(keyframe ? Wire.keyframeFlag : 0)
        withUnsafeBytes(of: timestampUs.bigEndian) { prefix.append(contentsOf: $0) }
        write(kind: Wire.kindUnit, prefix: prefix, body: data)
    }

    func error(_ failure: HelperFailure) {
        json(["type": "error", "reason": failure.reason.rawValue, "detail": failure.detail])
    }

    private func write(kind: UInt8, prefix: Data, body: Data) {
        let length = UInt32(1 + prefix.count + body.count)
        var header = Data(capacity: Wire.headerBytes + 1)
        withUnsafeBytes(of: length.bigEndian) { header.append(contentsOf: $0) }
        header.append(kind)
        lock.lock()
        defer { lock.unlock() }
        for part in [header, prefix, body] where !part.isEmpty {
            if !writeAll(part) {
                // The server closed our stdout: nobody is listening any more.
                exit(0)
            }
        }
    }

    private func writeAll(_ data: Data) -> Bool {
        data.withUnsafeBytes { raw -> Bool in
            guard var at = raw.baseAddress else { return true }
            var left = raw.count
            while left > 0 {
                let n = Darwin.write(STDOUT_FILENO, at, left)
                if n < 0 {
                    if errno == EINTR { continue }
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
