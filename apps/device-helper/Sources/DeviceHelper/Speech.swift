import AVFAudio
import Darwin
import Foundation
import Speech

// aftermath-device-helper --speech: on-device dictation for the composer, over stdio.
//
// The desktop main spawns one long-lived process on the first dictation and keeps it (the model
// stays loaded between sessions); one session runs at a time. It is a separate mode of this binary
// so it ships, signs and resolves exactly like the device stream. Recognition is Apple's
// SpeechAnalyzer (macOS 26) with SpeechTranscriber, or DictationTranscriber for the languages
// SpeechTranscriber lacks. Where SpeechAnalyzer has no model for a language on this Mac (Apple
// never installs DictationTranscriber's Turkish asset on macOS 26), the legacy SFSpeechRecognizer
// runs it, on device only (SpeechPlan.swift decides). No audio leaves the Mac. The helper
// never opens the microphone; the renderer captures it and sends the samples here.
//
// Wire: newline-delimited JSON, both ways (unlike the stream's binary framing: audio is small).
// Audio is base64 PCM, signed 16-bit little-endian, mono, 16 kHz.
//
// In:
//   {type:"start", id, locale, words, whisper?}
//                                       locale: BCP-47, "" for the system's; words: names the
//                                       recogniser should expect (contextual strings), may be [];
//                                       whisper: the folder of the Whisper model that reads this
//                                       dictation (Whisper.swift; its "" locale is told from the
//                                       speech), left out for Apple's recognisers
//   {type:"audio", id, pcm}             the next chunk of that session's audio
//   {type:"stop", id}                   end of speech: what is left is finalised, then `done`
//   {type:"cancel", id}                 drop the session: `done` with cancelled true
// Out:
//   {type:"ready", available, locales?, installed?, reason?}
//                                       once, first. locales: BCP-47 ids a dictation can run in;
//                                       installed: those that start without a download.
//                                       reason: "macos" (needs macOS 26) | "unavailable" (no
//                                       on-device transcriber on this Mac)
//   {type:"state", id, state}           state: "preparing" | "downloading" (the locale's model is
//                                       being installed) | "listening"
//   {type:"text", id, final, volatile}  the session's text so far: settled, then still changing
//   {type:"error", id, reason, detail}  reason: "unsupported-locale" (nothing here knows the
//                                       language) | "locale-unavailable" (this Mac isn't offered
//                                       its model) | "assets" (the model's download failed) |
//                                       "speech-denied" (speech recognition not allowed; the
//                                       legacy recogniser needs it) | "analyzer" |
//                                       "whisper-failed" (its model didn't load or read); the session's `done` follows
//   {type:"done", id, text, cancelled}  the last message of every session
// Unreadable lines and commands for another session are skipped (stderr). End of stdin ends the
// process, exit 0.

/// Everything the reader thread hands to the session loop (parsed there, so only Sendable values
/// cross threads).
enum SpeechCommand: Sendable {
    case start(id: String, locale: String, words: [String], whisper: String?)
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
            return .start(id: id, locale: locale, words: Array(words.prefix(maxWords)), whisper: object["whisper"] as? String)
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

/// The wire's PCM (Int16, 16 kHz, mono), or another format's buffers, into buffers of the
/// recogniser's own format.
@available(macOS 26.0, *)
final class PCMConverter {
    static let wireFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true
    )!

    private let source: AVAudioFormat
    private let target: AVAudioFormat
    private let converter: AVAudioConverter?

    init(from source: AVAudioFormat = PCMConverter.wireFormat, to target: AVAudioFormat) throws {
        self.source = source
        self.target = target
        if target == source {
            converter = nil
        } else {
            guard let converter = AVAudioConverter(from: source, to: target) else {
                throw SpeechFailure(reason: "analyzer", detail: "no converter from \(source) to \(target)")
            }
            converter.primeMethod = .none
            self.converter = converter
        }
    }

    /// Wire PCM (the converter must be from the wire format).
    func convert(_ pcm: Data) -> AVAudioPCMBuffer? {
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard frames > 0, let input = AVAudioPCMBuffer(pcmFormat: PCMConverter.wireFormat, frameCapacity: frames),
              let destination = input.int16ChannelData?[0]
        else { return nil }
        input.frameLength = frames
        pcm.withUnsafeBytes { raw in
            if let source = raw.baseAddress { memcpy(destination, source, Int(frames) * 2) }
        }
        return convert(input)
    }

    func convert(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let converter else { return input }
        let ratio = target.sampleRate / source.sampleRate
        let capacity = AVAudioFrameCount((Double(input.frameLength) * ratio).rounded(.up)) + 64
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

/// The recogniser for one language. SpeechTranscriber (the newer model) speaks only a handful of
/// languages; DictationTranscriber runs the system dictation's on-device models, which cover many
/// more (Turkish among them). The first that supports the language is used.
@available(macOS 26.0, *)
enum Transcriber: Sendable {
    case speech(SpeechTranscriber)
    case dictation(DictationTranscriber)

    var module: any SpeechModule {
        switch self {
        case let .speech(transcriber): transcriber
        case let .dictation(transcriber): transcriber
        }
    }

    var kind: String {
        switch self {
        case .speech: "speech"
        case .dictation: "dictation"
        }
    }

    /// A live recogniser for `wanted` (volatile results on), and the locale it resolved to; nil
    /// when neither transcriber supports the language. Optional pre-fetched locale maps avoid
    /// redundant `supportedLocale(equivalentTo:)` XPC calls when probing all locales in bulk.
    static func make(
        for wanted: Locale,
        speechMap: [String: Locale]? = nil,
        dictationMap: [String: Locale]? = nil
    ) async -> (Transcriber, Locale)? {
        let tag = wanted.identifier(.bcp47)
        if SpeechTranscriber.isAvailable {
            // Fast path: exact BCP47 hit in pre-fetched map; fall back to system equivalence matching on miss.
            let resolved: Locale?
            if let hit = speechMap?[tag] {
                resolved = hit
            } else {
                resolved = await SpeechTranscriber.supportedLocale(equivalentTo: wanted)
            }
            if let locale = resolved {
                let transcriber = SpeechTranscriber(
                    locale: locale,
                    transcriptionOptions: [],
                    reportingOptions: [.volatileResults, .fastResults],
                    attributeOptions: []
                )
                return (.speech(transcriber), locale)
            }
        }
        let dictResolved: Locale?
        if let hit = dictationMap?[tag] {
            dictResolved = hit
        } else {
            dictResolved = await DictationTranscriber.supportedLocale(equivalentTo: wanted)
        }
        if let locale = dictResolved {
            let transcriber = DictationTranscriber(
                locale: locale,
                contentHints: [],
                // Dictation's models leave punctuation out unless asked; SpeechTranscriber adds it.
                transcriptionOptions: [.punctuation],
                reportingOptions: [.volatileResults],
                attributeOptions: []
            )
            return (.dictation(transcriber), locale)
        }
        return nil
    }

    /// The state of this transcriber's model on this Mac. Not `installedLocales`: that lists the
    /// system dictation's languages even where Apple offers SpeechAnalyzer no asset (e.g. Turkish).
    func asset() async -> LocaleOffer.Asset {
        switch await AssetInventory.status(forModules: [module]) {
        case .installed: .installed
        case .supported, .downloading: .downloadable
        case .unsupported: .unsupported
        @unknown default: .unsupported
        }
    }

    var offerKind: LocaleOffer.Kind {
        switch self {
        case .speech: .speech
        case .dictation: .dictation
        }
    }

    /// The languages to report in `ready` (see `reportedLocales`), each judged by the recogniser a
    /// dictation in it would actually run. Uses already-fetched locale lists + bounded concurrency
    /// instead of ~300 serial XPC round-trips.
    static func locales() async -> (supported: [String], installed: [String]) {
        let dictSupported = await DictationTranscriber.supportedLocales
        var dictationMap: [String: Locale] = [:]
        dictationMap.reserveCapacity(dictSupported.count)
        for loc in dictSupported { dictationMap[loc.identifier(.bcp47)] = loc }

        var speechMap: [String: Locale] = [:]
        if SpeechTranscriber.isAvailable {
            let speechSupported = await SpeechTranscriber.supportedLocales
            speechMap.reserveCapacity(speechSupported.count)
            for loc in speechSupported { speechMap[loc.identifier(.bcp47)] = loc }
        }

        var tags = Set(dictationMap.keys)
        tags.formUnion(speechMap.keys)
        tags.formUnion(SFSpeechRecognizer.supportedLocales().map { $0.identifier(.bcp47) })

        let allTags = Array(tags)
        let maxConcurrent = 12
        var offers: [String: LocaleOffer] = [:]
        offers.reserveCapacity(allTags.count)
        let sMap = speechMap
        let dMap = dictationMap
        await withTaskGroup(of: (String, LocaleOffer).self) { group in
            var next = 0
            for _ in 0..<min(maxConcurrent, allTags.count) {
                let tag = allTags[next]
                next += 1
                group.addTask {
                    let (offer, _) = await Engine.offer(for: Locale(identifier: tag), speechMap: sMap, dictationMap: dMap)
                    return (tag, offer)
                }
            }
            while let (tag, offer) = await group.next() {
                offers[tag] = offer
                if next < allTags.count {
                    let nextTag = allTags[next]
                    next += 1
                    group.addTask {
                        let (offer, _) = await Engine.offer(for: Locale(identifier: nextTag), speechMap: sMap, dictationMap: dMap)
                        return (nextTag, offer)
                    }
                }
            }
        }
        return reportedLocales(offers)
    }

    /// Calls `took` with each result's text and whether it is final, until the results end.
    func forEachResult(_ took: @Sendable (String, Bool) async -> Void) async throws {
        switch self {
        case let .speech(transcriber):
            for try await result in transcriber.results { await took(String(result.text.characters), result.isFinal) }
        case let .dictation(transcriber):
            for try await result in transcriber.results { await took(String(result.text.characters), result.isFinal) }
        }
    }
}

/// The recogniser a dictation runs on, once ready to take audio.
@available(macOS 26.0, *)
enum Engine {
    case analyzer(Transcriber, Locale)
    case legacy(SFSpeechRecognizer)

    /// What this Mac offers for `wanted` (see `EnginePlan.choose`), with SpeechAnalyzer's
    /// transcriber for it, if any.
    static func offer(
        for wanted: Locale,
        speechMap: [String: Locale]? = nil,
        dictationMap: [String: Locale]? = nil
    ) async -> (LocaleOffer, (Transcriber, Locale)?) {
        let made = await Transcriber.make(for: wanted, speechMap: speechMap, dictationMap: dictationMap)
        var offer = LocaleOffer()
        if let (transcriber, _) = made { offer.analyzer = (transcriber.offerKind, await transcriber.asset()) }
        if let recognizer = legacyRecognizer(for: wanted) {
            offer.legacy = recognizer.supportsOnDeviceRecognition ? .onDevice : .serverOnly
        }
        return (offer, made)
    }

    /// The recogniser for `wanted`, its model installed first if it must be (`downloading` is
    /// called before an install starts). Throws a `SpeechFailure` with the wire's reason.
    static func prepare(for wanted: Locale, downloading: () -> Void) async throws -> Engine {
        let (offer, made) = await offer(for: wanted)
        let plan = EnginePlan.choose(offer)
        log("speech: \(wanted.identifier(.bcp47)): \(offer.analyzer.map { "\($0.kind) model \($0.asset)" } ?? "no analyzer"), legacy \(offer.legacy) → \(plan)")
        switch plan {
        case let .unavailable(reason):
            throw SpeechFailure(reason: reason, detail: wanted.identifier)
        case .legacy:
            return try await legacy(for: wanted)
        case .analyzer:
            guard let (transcriber, locale) = made else { throw SpeechFailure(reason: "analyzer", detail: "no transcriber") }
            return .analyzer(transcriber, locale)
        case let .download(fallback):
            guard let (transcriber, locale) = made else { throw SpeechFailure(reason: "analyzer", detail: "no transcriber") }
            do {
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber.module]) {
                    downloading()
                    try await request.downloadAndInstall()
                }
                return .analyzer(transcriber, locale)
            } catch {
                log("speech: the \(locale.identifier(.bcp47)) model didn't install: \(error)")
                if fallback { return try await legacy(for: wanted) }
                throw SpeechFailure(reason: await installFailureReason(error, transcriber), detail: String(describing: error))
            }
        }
    }

    /// "locale-unavailable" when Apple never offers this Mac the model (the asset is unsupported,
    /// or the install ended "Not Installing": nothing was ever going to download), else "assets"
    /// (a download that failed, e.g. offline).
    private static func installFailureReason(_ error: Error, _ transcriber: Transcriber) async -> String {
        if await transcriber.asset() == .unsupported { return "locale-unavailable" }
        if String(describing: error).contains("Not Installing") { return "locale-unavailable" }
        return "assets"
    }

    /// The legacy recogniser's languages, as BCP-47 ids (asked once: the list doesn't change).
    private static let legacyLocales = SFSpeechRecognizer.supportedLocales().map { $0.identifier(.bcp47) }

    /// The legacy recogniser for `wanted` or the closest language it has (`matchLocale`).
    static func legacyRecognizer(for wanted: Locale) -> SFSpeechRecognizer? {
        guard let tag = matchLocale(wanted.identifier(.bcp47), among: legacyLocales) else { return nil }
        return SFSpeechRecognizer(locale: Locale(identifier: tag))
    }

    /// The legacy recogniser for `wanted`, on device, once the user allows speech recognition.
    private static func legacy(for wanted: Locale) async throws -> Engine {
        guard let recognizer = legacyRecognizer(for: wanted), recognizer.supportsOnDeviceRecognition else {
            throw SpeechFailure(reason: "locale-unavailable", detail: wanted.identifier)
        }
        var status = SFSpeechRecognizer.authorizationStatus()
        if status == .notDetermined {
            status = await withCheckedContinuation { done in
                SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0) }
            }
        }
        guard status == .authorized else {
            throw SpeechFailure(reason: "speech-denied", detail: "speech recognition authorization: \(status.rawValue)")
        }
        return .legacy(recognizer)
    }
}

/// One dictation on the legacy recogniser (`SFSpeechRecognizer`), on device only: audio never
/// leaves the Mac, as with SpeechAnalyzer. Used for the languages SpeechAnalyzer can't provide here.
///
/// The recogniser may end a request on its own before the user stops (a final result after a long
/// utterance, or "no speech detected" after a silent start): the dictation then goes on in a new
/// request, so it never stops listening while the session does.
@available(macOS 26.0, *)
final class LegacyRecognition: @unchecked Sendable {
    /// Each result's text and whether it is final (a final ends one request's text: the next
    /// request's results are new text); ends after the end of audio, or throws when recognition
    /// fails while still listening.
    let results: AsyncThrowingStream<(String, Bool), Error>
    let format: AVAudioFormat
    private let recognizer: SFSpeechRecognizer
    private let words: [String]
    private let output: AsyncThrowingStream<(String, Bool), Error>.Continuation
    /// Recursive: a callback may come while a request is being started.
    private let lock = NSRecursiveLock()
    // Guarded by `lock`.
    private var request: SFSpeechAudioBufferRecognitionRequest
    private var task: SFSpeechRecognitionTask?
    /// Bumped with each request, so a replaced request's late callbacks are ignored.
    private var generation = 0
    private var ended = false
    /// The current request's last partial text (each partial is the whole request's text so far).
    private var partial = ""

    init(_ recognizer: SFSpeechRecognizer, words: [String]) {
        self.recognizer = recognizer
        self.words = words
        request = LegacyRecognition.makeRequest(words)
        format = request.nativeAudioFormat
        (results, output) = AsyncThrowingStream.makeStream(of: (String, Bool).self)
        lock.withLock { startRequest() }
    }

    private static func makeRequest(_ words: [String]) -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = true
        request.addsPunctuation = true
        request.taskHint = .dictation
        request.contextualStrings = words
        return request
    }

    /// Starts recognising `request` (call with `lock` held).
    private func startRequest() {
        generation += 1
        partial = ""
        let mine = generation
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            self?.handle(result, error, generation: mine)
        }
    }

    private func handle(_ result: SFSpeechRecognitionResult?, _ error: Error?, generation mine: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard mine == generation else { return }
        if let result {
            let text = result.bestTranscription.formattedString
            if result.isFinal {
                // After a long silence the end of audio can bring an empty final: the request's
                // last partial (what the panel shows) is its text then, not nothing.
                output.yield((legacyFinalText(text, lastPartial: partial), true))
                partial = ""
            } else {
                partial = text
                output.yield((text, false))
            }
            if result.isFinal {
                if ended {
                    output.finish()
                } else {
                    // The recogniser closed this request while the user still speaks: go on in a new one.
                    request = LegacyRecognition.makeRequest(words)
                    startRequest()
                }
                return
            }
        }
        guard let error else { return }
        if ended {
            // After the end of audio an error is the recogniser having nothing more ("no speech
            // detected"): the dictation ends with what it had.
            log("speech: legacy recogniser ended: \(error)")
            output.finish()
        } else if LegacyRecognition.isNoSpeech(error) {
            // Silence so far (the user hasn't started speaking): keep listening in a new request.
            request = LegacyRecognition.makeRequest(words)
            startRequest()
        } else {
            output.finish(throwing: error)
        }
    }

    /// The recogniser's "no speech detected" (kAFAssistantErrorDomain 1110).
    private static func isNoSpeech(_ error: Error) -> Bool {
        let error = error as NSError
        return error.domain == "kAFAssistantErrorDomain" && error.code == 1110
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock { request }.append(buffer)
    }

    /// No more audio: the final result follows, then `results` ends; past `timeout` (seconds) it
    /// ends without it.
    func endAudio(timeout: TimeInterval = 5) {
        let request = lock.withLock {
            ended = true
            return self.request
        }
        request.endAudio()
        let output = self.output
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { output.finish() }
    }

    func cancel() {
        let task = lock.withLock {
            ended = true
            return self.task
        }
        task?.cancel()
        output.finish()
    }
}

/// One dictation, whichever recogniser runs it: from `start` to its `done`.
protocol SpeechSession: Actor {
    nonisolated var id: String { get }
    func run(locale: String, words: [String]) async
    func append(_ pcm: Data) async
    func stop() async
    func cancel() async
}

/// One dictation on Apple's recognisers.
@available(macOS 26.0, *)
actor DictationSession: SpeechSession {
    nonisolated let id: String
    private var analyzer: SpeechAnalyzer?
    /// Set instead of `analyzer`/`input` when the legacy recogniser runs the dictation.
    private var legacy: LegacyRecognition?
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
            let id = self.id
            let engine = try await Engine.prepare(for: wanted) {
                SpeechOut.send(["type": "state", "id": id, "state": "downloading"])
            }
            if cancelled || finished { return }
            switch engine {
            case let .analyzer(transcriber, locale):
                log("speech: \(locale.identifier(.bcp47)) with the \(transcriber.kind) transcriber")
                try await startAnalyzer(transcriber, words: words)
            case let .legacy(recognizer):
                log("speech: \(wanted.identifier(.bcp47)) with the legacy recogniser, on device")
                try startLegacy(recognizer, words: words)
            }
            // Cancelled (or ended) while it got ready: `done` went out already; release the recogniser.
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

    /// SpeechAnalyzer, started and taking input (`analyzer`, `input`, `converter` set).
    private func startAnalyzer(_ transcriber: Transcriber, words: [String]) async throws {
        let module = transcriber.module
        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) ?? PCMConverter.wireFormat
        let converter = try PCMConverter(to: format)
        let analyzer = SpeechAnalyzer(
            modules: [module],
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
                try await transcriber.forEachResult { [weak self] text, final in await self?.took(text, final: final) }
            } catch {
                // The recogniser broke mid-dictation: say so and end it with what it had.
                await self?.failed(SpeechFailure(reason: "analyzer", detail: String(describing: error)))
                await self?.abandon()
            }
        }
        self.converter = converter
        self.input = input
    }

    /// The legacy recogniser, taking input (`legacy`, `converter` set).
    private func startLegacy(_ recognizer: SFSpeechRecognizer, words: [String]) throws {
        let recognition = LegacyRecognition(recognizer, words: words)
        // Held from here, so a failure or a cancel below releases it (`teardown`).
        legacy = recognition
        converter = try PCMConverter(to: recognition.format)
        results = Task { [weak self] in
            do {
                for try await (text, final) in recognition.results { await self?.took(text, final: final) }
            } catch {
                await self?.failed(SpeechFailure(reason: "analyzer", detail: String(describing: error)))
                await self?.abandon()
            }
        }
    }

    /// A recogniser is taking audio.
    private var ready: Bool { input != nil || legacy != nil }

    func append(_ pcm: Data) {
        if cancelled || stopRequested || finished { return }
        if !ready {
            pending.append(pcm)
        } else {
            feed(pcm)
        }
    }

    func stop() async {
        if stopRequested || finished { return }
        stopRequested = true
        // Not ready yet: `run` finishes the input once it is.
        if ready { await finishInput() }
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

    /** Stops the input and the recogniser, whatever state they are in (idempotent). */
    private func teardown() async {
        input?.finish()
        input = nil
        legacy?.cancel()
        legacy = nil
        if let analyzer {
            self.analyzer = nil
            await analyzer.cancelAndFinishNow()
        }
        results?.cancel()
    }

    private func feed(_ pcm: Data) {
        guard let buffer = converter?.convert(pcm) else { return }
        if let legacy {
            legacy.append(buffer)
        } else {
            input?.yield(AnalyzerInput(buffer: buffer))
        }
    }

    private func finishInput() async {
        if stopping || finished { return }
        stopping = true
        input?.finish()
        legacy?.endAudio()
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
    private var current: (any SpeechSession)?

    func handle(_ command: SpeechCommand) async {
        switch command {
        case let .start(id, locale, words, whisper):
            if let old = current { await old.cancel() }
            let session: any SpeechSession = whisper.map { WhisperSession(id: id, model: $0) } ?? DictationSession(id: id)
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
        let (supported, installed) = await Transcriber.locales()
        if !supported.isEmpty {
            SpeechOut.send(["type": "ready", "available": true, "locales": supported, "installed": installed])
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

/// The settled text of a file transcription, gathered from the results task.
private actor FinalText {
    private(set) var text = ""
    func add(_ piece: String) { text = joinTranscript(text, piece) }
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
            let engine = try await Engine.prepare(for: wanted) { log("speech: installing the \(wanted.identifier) model…") }
            let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
            guard case let .analyzer(transcriber, locale) = engine else {
                guard case let .legacy(recognizer) = engine else { exit(ExitCode.failed) }
                let text = try await transcribeLegacy(file, recognizer)
                print("[\(wanted.identifier(.bcp47)) · legacy] \(text)")
                exit(ExitCode.ok)
            }
            let collected = FinalText()
            let collector = Task {
                try await transcriber.forEachResult { text, final in
                    if final { await collected.add(text) }
                }
            }
            let analyzer = SpeechAnalyzer(modules: [transcriber.module])
            try await analyzer.start(inputAudioFile: file, finishAfterFile: true)
            try await collector.value
            let text = await collected.text
            print("[\(locale.identifier(.bcp47)) · \(transcriber.kind)] \(text)")
            exit(ExitCode.ok)
        } catch let failure as SpeechFailure {
            log("speech: \(failure.reason): \(failure.detail)")
            exit(ExitCode.failed)
        } catch {
            log("speech: \(error)")
            exit(ExitCode.failed)
        }
    }
    dispatchMain()
}

/// `file` through the legacy recogniser, the same way a dictation feeds it: buffer by buffer.
@available(macOS 26.0, *)
private extension AVAudioFile {
    var duration: TimeInterval { Double(length) / processingFormat.sampleRate }
}

@available(macOS 26.0, *)
private func transcribeLegacy(_ file: AVAudioFile, _ recognizer: SFSpeechRecognizer) async throws -> String {
    let recognition = LegacyRecognition(recognizer, words: [])
    let converter = try PCMConverter(from: file.processingFormat, to: recognition.format)
    while file.framePosition < file.length,
          let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096) {
        try file.read(into: buffer)
        if buffer.frameLength == 0 { break }
        if let converted = converter.convert(buffer) { recognition.append(converted) }
    }
    // The whole file is queued at once: give the recogniser time to work through it.
    recognition.endAudio(timeout: max(30, file.duration * 2))
    var text = ""
    for try await (piece, final) in recognition.results where final { text = joinTranscript(text, piece) }
    return text
}
