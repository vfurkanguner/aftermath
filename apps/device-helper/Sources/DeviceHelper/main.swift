import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import IOSurface

// aftermath-device-helper
//
//   aftermath-device-helper --probe         one JSON line {ok, xcodePath, simulatorKitPath, reason?}; exit 0
//   aftermath-device-helper --udid <UDID> [--set <path>]
//                                           stream that booted simulator over stdio (Protocol.swift);
//                                           --set names a non-default device set (simctl --set)
//   aftermath-device-helper --speech        on-device dictation over stdio (Speech.swift)
//                                           [--whisper <model> [--words a,b]]: with Whisper instead
//   aftermath-device-helper --whisper-warm <model>   loads the Whisper model once (Whisper.swift)
//   aftermath-device-helper --speak [--voice <id>]   reads stdin aloud in its own language (Speak.swift)
//   aftermath-device-helper --voices        one JSON line: the voices on this Mac
//   aftermath-device-helper --tcc-probe     one JSON line {screenRecording, accessibility}: what THIS process
//                                           (a plain child of Aftermath, as an agent's Bash is) may do; never asks
//   aftermath-device-helper --speech-file <path> [--locale <id>]
//                                           transcribe one audio file and print it (a manual check)
//
// Exit codes of a stream: 0 when stdin closes (the server ended the session), 2 after an `error`
// message, 65 after `error protocol` (a frame from the server that cannot be read), 64 for a usage
// error. Every ending has a hard deadline: nothing (a full stdout pipe, an encoder flush) keeps
// the helper alive past it.

enum ExitCode {
    static let ok: Int32 = 0
    static let failed: Int32 = 2
    static let usage: Int32 = 64
    static let protocolError: Int32 = 65
}

/// How long an ending waits for the frame in flight, and then for its own `error` frame.
private let endingWaitSeconds = 0.5
/// Past this, the process ends whatever is blocked (a backstop: `finish` is bounded already).
private let backstopSeconds = 1.5

/// Ends the process with `code`. The stream ends on a frame boundary (the frame in flight is
/// finished, no new one starts), the `error` goes last, then `_exit`. Nothing is drained or
/// unregistered: process exit releases the display callbacks, the HID client and the encoder, and
/// the next helper attaches to the device as usual (phase 12 proves it).
func terminate(_ code: Int32, failure: HelperFailure? = nil) -> Never {
    DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + backstopSeconds) { _exit(code) }
    if let failure { log("\(failure.reason.rawValue): \(failure.detail)") }
    Output.shared.finish(last: failure.map(Output.errorObject), wait: endingWaitSeconds)
    _exit(code)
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
    /// The orientation this helper last set (`portrait` at start: the guest's own orientation is
    /// not readable). Only the stdin thread touches it.
    private var orientation = "portrait"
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

    /// `{type:"state"}`: paused, whether frame callbacks are registered, the orientation.
    private func emitState() {
        let paused = display.queue.sync { self.paused }
        Output.shared.json([
            "type": "state",
            "paused": paused,
            "callbacksRegistered": display.isRegistered,
            "orientation": orientation,
        ])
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
            let ok = Rotation.rotate(simulator, to: name)
            if ok { orientation = name } else { log("rotation to \(name) failed") }
            Output.shared.json(["type": "rotated", "to": name, "ok": ok])
            emitState()
        case .pause:
            // CoreSimulator stops calling us, not only the encoder.
            display.stop()
            display.queue.sync {
                self.paused = true
                self.encoder.pause()
            }
            emitState()
        case .resume:
            display.queue.sync {
                self.paused = false
                self.encoder.resume()
            }
            start()
            display.queue.async { self.encodeNow() }
            emitState()
        case let .protocolError(detail):
            terminate(ExitCode.protocolError, failure: HelperFailure(reason: .protocol, detail: detail))
        case .end:
            terminate(ExitCode.ok)
        }
    }

    /// Ends the session with `not-booted` once the device is no longer booted.
    func watchBootState() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + bootCheckSeconds, repeating: bootCheckSeconds)
        timer.setEventHandler { [self] in
            guard !simulator.isBooted else { return }
            terminate(ExitCode.failed, failure: HelperFailure(reason: .notBooted, detail: "the device shut down"))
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
    terminate(ExitCode.failed, failure: failure)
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
        "orientation": "portrait",
        "callbacks": display.callbacksKind,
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
// Computer use lives in its own app ("Aftermath Computer Use", Sources/ComputerUse) with its own
// macOS permissions; this probe proves a child of Aftermath never gains them (e2e).
if arguments.first == "--tcc-probe" {
    print("{\"screenRecording\":\(CGPreflightScreenCaptureAccess()),\"accessibility\":\(AXIsProcessTrusted())}")
    exit(ExitCode.ok)
}
// Dictation (Speech.swift): its own mode, nothing of the device stream runs.
if arguments.first == "--speech" {
    runSpeech()
}
if arguments.first == "--speech-file", arguments.count >= 2 {
    let localeIndex = arguments.firstIndex(of: "--locale")
    let locale = localeIndex.flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil } ?? ""
    if let at = arguments.firstIndex(of: "--whisper"), at + 1 < arguments.count {
        let words = arguments.firstIndex(of: "--words").flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil } ?? ""
        runWhisperFile(path: arguments[1], model: arguments[at + 1], locale: locale, words: words.split(separator: ",").map(String.init))
    }
    runSpeechFile(path: arguments[1], locale: locale)
}
if arguments.first == "--whisper-warm", arguments.count == 2 {
    runWhisperWarm(model: arguments[1])
}
// Voice mode's replies read aloud (Speak.swift).
if arguments.first == "--voices" {
    runVoices()
}
if arguments.first == "--speak" {
    runSpeak(voice: arguments.count >= 3 && arguments[1] == "--voice" ? arguments[2] : "")
}
// Task 5b: a device set is required. Aftermath's devices live in its own set; without `--set` the
// helper would reach the owner's default set, so it refuses instead (defence in depth).
if let index = arguments.firstIndex(of: "--udid"), index + 1 < arguments.count,
   let setIndex = arguments.firstIndex(of: "--set"), setIndex + 1 < arguments.count,
   !arguments[setIndex + 1].isEmpty, !arguments[setIndex + 1].hasPrefix("--") {
    runStream(udid: arguments[index + 1], deviceSetPath: arguments[setIndex + 1])
}
log("usage: aftermath-device-helper --probe | --udid <UDID> --set <path> | --speech | --speech-file <path> [--locale <id>] | --speak [--voice <id>] | --voices | --tcc-probe")
exit(ExitCode.usage)
