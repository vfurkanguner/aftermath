import Darwin
import Foundation
import IOSurface

// aftermath-device-helper
//
//   aftermath-device-helper --probe         one JSON line {ok, xcodePath, simulatorKitPath, reason?}; exit 0
//   aftermath-device-helper --udid <UDID> [--set <path>]
//                                           stream that booted simulator over stdio (Protocol.swift);
//                                           --set names a non-default device set (simctl --set)
//
// Exit codes of a stream: 0 when stdin closes (the server ended the session), 2 after an `error`
// message, 64 for a usage error.

enum ExitCode {
    static let ok: Int32 = 0
    static let failed: Int32 = 2
    static let usage: Int32 = 64
}

/// How long a just-booted device may take to publish its display port.
private let displayWaitSeconds = 5.0
private let displayRetrySeconds = 0.25
/// How often the session checks that the device is still booted.
private let bootCheckSeconds = 1.0

/// The pacing, pause and input of one streaming session.
final class Session: @unchecked Sendable {
    private static let minFrameNanoseconds = UInt64(1_000_000_000 / Encoder.framesPerSecond) - 1_000_000

    private let simulator: Simulator
    private let display: Display
    private let encoder = Encoder()
    private let hid: HID?
    /// Points of the portrait screen.
    private let screenPoints: CGSize
    // Guarded by display.queue.
    private var paused = false
    private var lastEncode: UInt64 = 0
    private var encodeScheduled = false

    init(simulator: Simulator, display: Display, hid: HID?, screenPoints: CGSize) {
        self.simulator = simulator
        self.display = display
        self.hid = hid
        self.screenPoints = screenPoints
    }

    func start() {
        display.start { [weak self] _ in self?.frameArrived() }
    }

    /// On display.queue: encode now, or at the next 60 Hz slot if one was just encoded.
    private func frameArrived() {
        guard !paused else { return }
        let now = DispatchTime.now().uptimeNanoseconds
        let due = lastEncode + Session.minFrameNanoseconds
        if now >= due {
            encodeNow()
        } else if !encodeScheduled {
            encodeScheduled = true
            display.queue.asyncAfter(deadline: .now() + .nanoseconds(Int(due - now))) { [weak self] in
                guard let self else { return }
                self.encodeScheduled = false
                if !self.paused { self.encodeNow() }
            }
        }
    }

    private func encodeNow() {
        guard let surface = display.currentSurface() else { return }
        lastEncode = DispatchTime.now().uptimeNanoseconds
        encoder.encode(surface)
    }

    func handle(_ command: Command) {
        switch command {
        case let .touch(phase, x, y):
            hid?.touch(phase, x: x / screenPoints.width, y: y / screenPoints.height)
        case let .key(text):
            hid?.type(text)
        case let .button(name):
            if hid?.press(name) != true { log("unknown or unavailable button \(name)") }
        case let .rotate(name):
            if !Rotation.rotate(simulator, to: name) { log("rotation to \(name) failed") }
        case .pause:
            display.queue.async {
                self.paused = true
                self.encoder.pause()
            }
        case .resume:
            display.queue.async {
                self.paused = false
                self.encoder.resume()
                self.encodeNow()
            }
        case .end:
            stop()
            exit(ExitCode.ok)
        }
    }

    func stop() {
        display.stop()
        encoder.invalidate()
    }

    /// Ends the session with `not-booted` once the device is no longer booted.
    func watchBootState() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + bootCheckSeconds, repeating: bootCheckSeconds)
        timer.setEventHandler { [self] in
            guard !simulator.isBooted else { return }
            Output.shared.error(HelperFailure(reason: .notBooted, detail: "the device shut down"))
            stop()
            exit(ExitCode.failed)
        }
        timer.resume()
        bootTimer = timer
    }

    private var bootTimer: DispatchSourceTimer?
}

func log(_ line: String) {
    FileHandle.standardError.write(Data("device-helper: \(line)\n".utf8))
}

func fail(_ failure: HelperFailure) -> Never {
    Output.shared.error(failure)
    log("\(failure.reason.rawValue): \(failure.detail)")
    exit(ExitCode.failed)
}

func runProbe() -> Never {
    let json = Frameworks.probeJSON()
    if let data = try? JSONSerialization.data(withJSONObject: json, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }
    exit(ExitCode.ok)
}

func runStream(udid: String, deviceSetPath: String?) -> Never {
    let frameworks: LoadedFrameworks
    switch Frameworks.load() {
    case let .success(loaded): frameworks = loaded
    case let .failure(failure): fail(failure)
    }
    let simulator: Simulator
    switch Simulator.connect(developerDir: frameworks.developerDir, udid: udid, deviceSetPath: deviceSetPath) {
    case let .success(found): simulator = found
    case let .failure(failure): fail(failure)
    }

    var display: Display?
    let deadline = Date().addingTimeInterval(displayWaitSeconds)
    var lastFailure = HelperFailure(reason: .noDisplay, detail: "no display")
    while display == nil {
        switch simulator.openDisplay() {
        case let .success(opened): display = opened
        case let .failure(failure):
            lastFailure = failure
            if Date() > deadline { fail(lastFailure) }
            if !simulator.isBooted { fail(HelperFailure(reason: .notBooted, detail: "the device shut down")) }
            Thread.sleep(forTimeInterval: displayRetrySeconds)
        }
    }
    guard let display else { fail(lastFailure) }

    var hid: HID?
    do {
        hid = try HID(frameworks: frameworks, device: simulator.device)
    } catch {
        // The picture still streams; input is reported unavailable on stderr.
        log("input unavailable: \(error.detail)")
    }

    let scale = simulator.screenScale
    let points = CGSize(width: display.pixelSize.width / scale, height: display.pixelSize.height / scale)
    Output.shared.json([
        "type": "hello",
        "xcode": frameworks.xcodeVersion ?? "unknown",
        "screen": ["w": Double(points.width), "h": Double(points.height), "scale": scale],
        "input": hid != nil,
    ])

    let session = Session(simulator: simulator, display: display, hid: hid, screenPoints: points)
    session.start()
    session.watchBootState()
    Input { command in session.handle(command) }.start()
    dispatchMain()
}

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.contains("--probe") {
    runProbe()
}
if let index = arguments.firstIndex(of: "--udid"), index + 1 < arguments.count {
    let setIndex = arguments.firstIndex(of: "--set")
    let deviceSetPath = setIndex.flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
    runStream(udid: arguments[index + 1], deviceSetPath: deviceSetPath)
}
log("usage: aftermath-device-helper --probe | --udid <UDID> [--set <path>]")
exit(ExitCode.usage)
