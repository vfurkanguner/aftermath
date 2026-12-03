import AVFAudio
import Darwin
import Foundation
import Speech

// aftermath-device-helper --speech: on-device dictation for the composer, over stdio.
//
// The desktop main spawns one long-lived process on the first dictation and keeps it (the model
// stays loaded between sessions); one session runs at a time. It is a separate mode of this binary
// so it ships, signs and resolves exactly like the device stream. Recognition is Apple's
// SpeechAnalyzer + SpeechTranscriber (macOS 26): on device, no audio leaves the Mac. The helper
// never opens the microphone; the renderer captures it and sends the samples here.
//
// Wire: newline-delimited JSON, both ways (unlike the stream's binary framing: audio is small).
// Audio is base64 PCM, signed 16-bit little-endian, mono, 16 kHz.
//
// In:
//   {type:"start", id, locale, words}   locale: BCP-47, "" for the system's; words: names the
//                                       recogniser should expect (contextual strings), may be []
//   {type:"audio", id, pcm}             the next chunk of that session's audio
//   {type:"stop", id}                   end of speech: what is left is finalised, then `done`
//   {type:"cancel", id}                 drop the session: `done` with cancelled true
// Out:
//   {type:"ready", available, locales?, installed?, reason?}
//                                       once, first. locales: BCP-47 ids the transcriber supports;
//                                       installed: those whose model is on this Mac already.
//                                       reason: "macos" (needs macOS 26) | "unavailable" (no
//                                       on-device transcriber on this Mac)
//   {type:"state", id, state}           state: "preparing" | "downloading" (the locale's model is
//                                       being installed) | "listening"
//   {type:"text", id, final, volatile}  the session's text so far: settled, then still changing
//   {type:"error", id, reason, detail}  reason: "unsupported-locale" | "assets" | "analyzer";
//                                       the session's `done` follows
//   {type:"done", id, text, cancelled}  the last message of every session
// Unreadable lines and commands for another session are skipped (stderr). End of stdin ends the
// process, exit 0.

/// Everything the reader thread hands to the session loop (parsed there, so only Sendable values
/// cross threads).
enum SpeechCommand: Sendable {
    case start(id: String, locale: String, words: [String])
    case audio(id: String, pcm: Data)
    case stop(id: String)
    case cancel(id: String)

    /// The longest line accepted: a chunk of audio is a few kilobytes; anything near this is a
    /// broken stream.
    static let maxLine = 1 << 20
    /// Contextual strings past this are dropped: the recogniser wants a short list.
    static let maxWords = 200

    static func parse(_ line: Data) -> SpeechCommand? {
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let id = object["id"] as? String, !id.isEmpty
        else { return nil }
        switch object["type"] as? String {
        case "start":
            let locale = object["locale"] as? String ?? ""
            let words = (object["words"] as? [Any] ?? []).compactMap { $0 as? String }.filter { !$0.isEmpty }
            return .start(id: id, locale: locale, words: Array(words.prefix(maxWords)))
        case "audio":
            guard let base64 = object["pcm"] as? String, let pcm = Data(base64Encoded: base64) else { return nil }
            return .audio(id: id, pcm: pcm)
        case "stop":
            return .stop(id: id)
        case "cancel":
            return .cancel(id: id)
        default:
            return nil
        }
    }
}

/// The one writer of stdout in speech mode: one JSON object per line, never interleaved.
enum SpeechOut {
    private static let lock = NSLock()

    static func send(_ object: [String: Any]) {
        guard var line = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
        line.append(0x0A)
        lock.lock()
        defer { lock.unlock() }
        let written = line.withUnsafeBytes { raw -> Bool in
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
        // The desktop closed our stdout: nobody is listening any more.
        if !written { _exit(ExitCode.ok) }
    }
}

struct SpeechFailure: Error {
    let reason: String
    let detail: String
}

/// Joins two pieces of transcript with one space (both languages Aftermath dictates in, English
/// and Turkish, separate words with spaces).
func joinTranscript(_ head: String, _ tail: String) -> String {
    let a = head.trimmingCharacters(in: .whitespacesAndNewlines)
    let b = tail.trimmingCharacters(in: .whitespacesAndNewlines)
    if a.isEmpty { return b }
    if b.isEmpty { return a }
    return "\(a) \(b)"
}

/// The wire's PCM (Int16, 16 kHz, mono) into buffers of the analyzer's own format.
@available(macOS 26.0, *)
final class PCMConverter {
    static let wireFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true
    )!

    private let target: AVAudioFormat
    private let converter: AVAudioConverter?

    init(to target: AVAudioFormat) throws {
        self.target = target
        if target == PCMConverter.wireFormat {
            converter = nil
        } else {
            guard let converter = AVAudioConverter(from: PCMConverter.wireFormat, to: target) else {
                throw SpeechFailure(reason: "analyzer", detail: "no converter to \(target)")
            }
            converter.primeMethod = .none
            self.converter = converter
        }
    }

    func convert(_ pcm: Data) -> AVAudioPCMBuffer? {
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard frames > 0, let input = AVAudioPCMBuffer(pcmFormat: PCMConverter.wireFormat, frameCapacity: frames),
              let destination = input.int16ChannelData?[0]
        else { return nil }
        input.frameLength = frames
        pcm.withUnsafeBytes { raw in
            if let source = raw.baseAddress { memcpy(destination, source, Int(frames) * 2) }
        }
        guard let converter else { return input }
        let ratio = target.sampleRate / PCMConverter.wireFormat.sampleRate
        let capacity = AVAudioFrameCount((Double(frames) * ratio).rounded(.up)) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
        let feed = OneShotFeed(input)
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, outStatus in feed.next(outStatus) }
        guard status != .error, output.frameLength > 0 else {
            if let error { log("speech: conversion failed: \(error.localizedDescription)") }
            return nil
        }
        return output
    }
}

/// Hands the converter its one input buffer, then says "no more for now".
private final class OneShotFeed: @unchecked Sendable {
    private var buffer: AVAudioPCMBuffer?

    init(_ buffer: AVAudioPCMBuffer) {
        self.buffer = buffer
    }

    func next(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
        guard let buffer else {
            status.pointee = .noDataNow
            return nil
        }
        self.buffer = nil
        status.pointee = .haveData
        return buffer
    }
}

/// One dictation: from `start` to its `done`.
@available(macOS 26.0, *)
actor DictationSession {
    nonisolated let id: String
    private var analyzer: SpeechAnalyzer?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var converter: PCMConverter?
    /// Audio that came before the analyzer was ready (it loads, or its model installs).
    private var pending: [Data] = []
    private var results: Task<Void, Never>?
    private var settled = ""
    private var volatile = ""
    private var stopRequested = false
    private var stopping = false
    private var cancelled = false
    private var finished = false

    init(id: String) {
        self.id = id
    }

    func run(locale requested: String, words: [String]) async {
        if cancelled || finished { return }
        SpeechOut.send(["type": "state", "id": id, "state": "preparing"])
        do {
            let wanted = requested.isEmpty ? Locale.current : Locale(identifier: requested)
            guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) else {
                throw SpeechFailure(reason: "unsupported-locale", detail: wanted.identifier)
            }
            let transcriber = SpeechTranscriber(
                locale: locale,
                transcriptionOptions: [],
                reportingOptions: [.volatileResults, .fastResults],
                attributeOptions: []
            )
            do {
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                    SpeechOut.send(["type": "state", "id": id, "state": "downloading"])
                    try await request.downloadAndInstall()
                }
            } catch {
                throw SpeechFailure(reason: "assets", detail: String(describing: error))
            }
            if cancelled || finished { return }
            let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) ?? PCMConverter.wireFormat
            let converter = try PCMConverter(to: format)
            let analyzer = SpeechAnalyzer(
                modules: [transcriber],
                options: .init(priority: .userInitiated, modelRetention: .lingering)
            )
            // Held from here, so a failure or a cancel below releases it (`teardown`).
            self.analyzer = analyzer
            if !words.isEmpty {
                let context = AnalysisContext()
                context.contextualStrings[.general] = words
                try await analyzer.setContext(context)
            }
            try await analyzer.prepareToAnalyze(in: format)
            let (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
            try await analyzer.start(inputSequence: stream)
            results = Task { [weak self] in
                do {
                    for try await result in transcriber.results {
                        await self?.took(String(result.text.characters), final: result.isFinal)
                    }
                } catch {
                    // The recogniser broke mid-dictation: say so and end it with what it had.
                    await self?.failed(SpeechFailure(reason: "analyzer", detail: String(describing: error)))
                    await self?.abandon()
                }
            }
            self.converter = converter
            self.input = input
            // Cancelled (or ended) while it got ready: `done` went out already; release the analyzer.
            if cancelled || finished {
                await teardown()
                return
            }
            for chunk in pending { feed(chunk) }
            pending = []
            SpeechOut.send(["type": "state", "id": id, "state": "listening"])
            if stopRequested { await finishInput() }
        } catch let failure as SpeechFailure {
            failed(failure)
            finish()
            await teardown()
        } catch {
            failed(SpeechFailure(reason: "analyzer", detail: String(describing: error)))
            finish()
            await teardown()
        }
    }

    func append(_ pcm: Data) {
        if cancelled || stopRequested || finished { return }
        if input == nil {
            pending.append(pcm)
        } else {
            feed(pcm)
        }
    }

    func stop() async {
        if stopRequested || finished { return }
        stopRequested = true
        // Not ready yet: `run` finishes the input once it is.
        if input != nil { await finishInput() }
    }

    func cancel() async {
        if finished { return }
        cancelled = true
        // `done` first: the desktop hears it at once, whatever the analyzer takes to stop.
        finish()
        await teardown()
    }

    /** Ends a dictation whose recogniser failed: its settled text still goes out with `done`. */
    func abandon() async {
        if finished { return }
        finish()
        await teardown()
    }

    /** Stops the input and the analyzer, whatever state they are in (idempotent). */
    private func teardown() async {
        input?.finish()
        input = nil
        if let analyzer {
            self.analyzer = nil
            await analyzer.cancelAndFinishNow()
        }
        results?.cancel()
    }

    private func feed(_ pcm: Data) {
        guard let buffer = converter?.convert(pcm) else { return }
        input?.yield(AnalyzerInput(buffer: buffer))
    }

    private func finishInput() async {
        if stopping || finished { return }
        stopping = true
        input?.finish()
        do {
            try await analyzer?.finalizeAndFinishThroughEndOfInput()
        } catch {
            failed(SpeechFailure(reason: "analyzer", detail: String(describing: error)))
        }
        await results?.value
        finish()
    }

    private func took(_ text: String, final: Bool) {
        if finished { return }
        if final {
            settled = joinTranscript(settled, text)
            volatile = ""
        } else {
            volatile = text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        SpeechOut.send(["type": "text", "id": id, "final": settled, "volatile": volatile])
    }

    private func failed(_ failure: SpeechFailure) {
        if finished || cancelled { return }
        log("speech: \(failure.reason): \(failure.detail)")
        SpeechOut.send(["type": "error", "id": id, "reason": failure.reason, "detail": failure.detail])
    }

    private func finish() {
        if finished { return }
        finished = true
        let text = cancelled ? "" : joinTranscript(settled, volatile)
        SpeechOut.send(["type": "done", "id": id, "text": text, "cancelled": cancelled])
    }
}

/// Routes commands to the one current session; a new `start` cancels the one before it.
@available(macOS 26.0, *)
actor SpeechHub {
    private var current: DictationSession?

    func handle(_ command: SpeechCommand) async {
        switch command {
        case let .start(id, locale, words):
            if let old = current { await old.cancel() }
            let session = DictationSession(id: id)
            current = session
            Task { await session.run(locale: locale, words: words) }
        case let .audio(id, pcm):
            guard let session = current, session.id == id else { return }
            await session.append(pcm)
        case let .stop(id):
            guard let session = current, session.id == id else { return }
            // Finalising waits on the model; the loop keeps reading meanwhile.
            Task { await session.stop() }
        case let .cancel(id):
            guard let session = current, session.id == id else { return }
            current = nil
            await session.cancel()
        }
    }

    func end() async {
        await current?.cancel()
        current = nil
    }
}

/// Reads lines from stdin until it closes, parsing each into a command.
private func readSpeechCommands(_ deliver: (SpeechCommand) -> Void) {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    while true {
        let n = chunk.withUnsafeMutableBytes { Darwin.read(STDIN_FILENO, $0.baseAddress, $0.count) }
        if n < 0, errno == EINTR { continue }
        if n <= 0 { return }
        buffer.append(contentsOf: chunk[0 ..< n])
        while let newline = buffer.firstIndex(of: 0x0A) {
            let line = buffer.subdata(in: buffer.startIndex ..< newline)
            buffer.removeSubrange(buffer.startIndex ... newline)
            if line.isEmpty { continue }
            if let command = SpeechCommand.parse(line) {
                deliver(command)
            } else {
                log("speech: ignored an unreadable line")
            }
        }
        if buffer.count > SpeechCommand.maxLine {
            log("speech: dropped an overlong line")
            buffer.removeAll()
        }
    }
}

func runSpeech() -> Never {
    signal(SIGPIPE, SIG_IGN)
    guard #available(macOS 26.0, *) else {
        SpeechOut.send(["type": "ready", "available": false, "reason": "macos"])
        // Stay until the desktop lets go, so it reads the answer rather than an exit.
        readSpeechCommands { _ in }
        exit(ExitCode.ok)
    }
    let hub = SpeechHub()
    let (commands, deliver) = AsyncStream.makeStream(of: SpeechCommand.self)
    // One consumer, so commands are handled in the order they were read; `ready` goes first.
    Task {
        if SpeechTranscriber.isAvailable {
            let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }
            let installed = await SpeechTranscriber.installedLocales.map { $0.identifier(.bcp47) }
            SpeechOut.send(["type": "ready", "available": true, "locales": supported.sorted(), "installed": installed.sorted()])
        } else {
            SpeechOut.send(["type": "ready", "available": false, "reason": "unavailable"])
        }
        for await command in commands { await hub.handle(command) }
        await hub.end()
        exit(ExitCode.ok)
    }
    let reader = Thread {
        readSpeechCommands { deliver.yield($0) }
        deliver.finish()
    }
    reader.name = "aftermath.device-helper.speech-stdin"
    reader.start()
    dispatchMain()
}

/// `--speech-file <path> [--locale <id>]`: transcribes an audio file and prints the text (a manual
/// check of the recogniser on this Mac; the app never uses it).
func runSpeechFile(path: String, locale requested: String) -> Never {
    guard #available(macOS 26.0, *) else {
        log("speech: needs macOS 26")
        exit(ExitCode.failed)
    }
    Task {
        do {
            let wanted = requested.isEmpty ? Locale.current : Locale(identifier: requested)
            guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) else {
                log("speech: unsupported locale \(wanted.identifier)")
                exit(ExitCode.failed)
            }
            let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                log("speech: installing the \(locale.identifier) model…")
                try await request.downloadAndInstall()
            }
            let collector = Task { () -> String in
                var text = ""
                for try await result in transcriber.results where result.isFinal {
                    text = joinTranscript(text, String(result.text.characters))
                }
                return text
            }
            let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            try await analyzer.start(inputAudioFile: file, finishAfterFile: true)
            let text = try await collector.value
            print("[\(locale.identifier)] \(text)")
            exit(ExitCode.ok)
        } catch {
            log("speech: \(error)")
            exit(ExitCode.failed)
        }
    }
    dispatchMain()
}
