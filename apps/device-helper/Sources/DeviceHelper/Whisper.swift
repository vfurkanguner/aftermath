import AVFAudio
import Foundation
@preconcurrency import WhisperKit

// Dictation with Whisper (large-v3-turbo) instead of Apple's recognisers, when the owner downloaded
// it (Settings › Dictation): much better at Turkish and at English names inside another language. It
// speaks the same wire as Speech.swift and runs on this Mac only. The desktop downloads and checks
// the model's files (apps/desktop/src/whisper-model.ts); nothing here opens the network.
//
// Whisper is no streaming recogniser: the piece being spoken is read again and again while it grows
// (the live text), and once more when it ends (WhisperChunks.swift decides where).

/// The loaded model. One read at a time; let go after `idleSeconds` without one (it holds ~1 GB).
actor WhisperEngine {
    static let shared = WhisperEngine()
    private static let idleSeconds: UInt64 = 15 * 60
    /// The recogniser's names prompt: a long one makes Whisper drift.
    private static let maxPromptTokens = 100

    /// WhisperKit is a class without Sendable; `queue` keeps it to one call at a time.
    private struct Loaded: @unchecked Sendable {
        let path: String
        let kit: WhisperKit
    }

    struct Reading: Sendable {
        let text: String
        let language: String?
    }

    private var loaded: Loaded?
    private var queue: Task<Void, Never>?
    private var idle: Task<Void, Never>?

    func load(_ path: String) async throws {
        _ = try await exclusively { try await self.model(path) }
    }

    /// The text of `samples` (16 kHz mono). `language` nil: told from the audio, among the owner's.
    func read(_ samples: [Float], model path: String, language: String?, words: [String]) async throws -> Reading {
        try await exclusively {
            let model = try await self.model(path)
            return try await Self.read(samples, with: model, language: language, words: words)
        }
    }

    /// Runs `work` after every earlier call is done.
    private func exclusively<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
        let before = queue
        let task = Task { () throws -> T in
            await before?.value
            return try await work()
        }
        queue = Task { _ = try? await task.value }
        idle?.cancel()
        defer { releaseWhenIdle() }
        return try await task.value
    }

    private func releaseWhenIdle() {
        idle?.cancel()
        idle = Task {
            try? await Task.sleep(nanoseconds: Self.idleSeconds * 1_000_000_000)
            if !Task.isCancelled { self.loaded = nil }
        }
    }

    private func model(_ path: String) async throws -> Loaded {
        if let loaded, loaded.path == path { return loaded }
        let started = Date()
        let made = try await Self.make(path)
        loaded = made
        log("speech: whisper loaded in \(String(format: "%.1f", Date().timeIntervalSince(started))) s")
        return made
    }

    private nonisolated static func make(_ path: String) async throws -> Loaded {
        let config = WhisperKitConfig(
            modelFolder: path,
            tokenizerFolder: URL(fileURLWithPath: path).appendingPathComponent("tokenizer"),
            verbose: false,
            load: true,
            download: false
        )
        return Loaded(path: path, kit: try await WhisperKit(config))
    }

    private nonisolated static func read(_ samples: [Float], with model: Loaded, language: String?, words: [String]) async throws -> Reading {
        let kit = model.kit
        var spoken = language
        if spoken == nil {
            let guess = try await kit.detectLangauge(audioArray: samples)
            spoken = spokenLanguage(guess.langProbs, preferred: Locale.preferredLanguages) ?? guess.language
        }
        var prompt: [Int]?
        if !words.isEmpty, let tokenizer = kit.tokenizer {
            prompt = Array(tokenizer.encode(text: " " + words.joined(separator: ", ")).filter { $0 < tokenizer.specialTokens.specialTokenBegin }.prefix(maxPromptTokens))
        }
        let options = DecodingOptions(language: spoken, skipSpecialTokens: true, withoutTimestamps: true, promptTokens: prompt)
        let results = try await kit.transcribe(audioArray: samples, decodeOptions: options)
        return Reading(text: whisperText(results.map(\.text).joined(separator: " ")), language: spoken)
    }

    /// Whether Whisper knows `language` (a code: "tr").
    static func knows(_ language: String) -> Bool { Constants.languages.values.contains(language) }
}

/// One dictation read by Whisper: from `start` to its `done`, as `DictationSession` on Apple's.
actor WhisperSession: SpeechSession {
    nonisolated let id: String
    private let model: String
    private var chunks = WhisperChunks()
    private var settled = ""
    private var volatile = ""
    private var stopRequested = false
    private var cancelled = false
    private var finished = false

    init(id: String, model: String) {
        self.id = id
        self.model = model
    }

    func run(locale: String, words: [String]) async {
        if finished { return }
        SpeechOut.send(["type": "state", "id": id, "state": "preparing"])
        let language = locale.isEmpty ? nil : baseLanguage(locale)
        if let language, !WhisperEngine.knows(language) {
            fail("unsupported-locale", locale)
            return
        }
        do {
            try await WhisperEngine.shared.load(model)
            if finished { return }
            SpeechOut.send(["type": "state", "id": id, "state": "listening"])
            try await listen(language: language, words: words)
        } catch {
            fail("whisper-failed", String(describing: error))
        }
    }

    private func listen(language wanted: String?, words: [String]) async throws {
        var language = wanted
        while !finished {
            if chunks.isComplete || stopRequested {
                let last = stopRequested && !chunks.isComplete
                let upToDate = !chunks.voiceSinceSnapshot && !volatile.isEmpty
                let hasVoice = chunks.hasVoice
                let piece = chunks.close()
                // What was read since the last word is the piece's text already.
                if upToDate {
                    settle(volatile)
                } else if hasVoice {
                    let reading = try await WhisperEngine.shared.read(piece, model: model, language: language, words: words)
                    if finished { return }
                    settle(reading.text)
                }
                if last { finish() }
            } else if chunks.hasVoice, chunks.voiceSinceSnapshot {
                let reading = try await WhisperEngine.shared.read(chunks.snapshot(), model: model, language: language, words: words)
                if finished { return }
                // Told from a second or two of speech at least, it holds for the dictation.
                if language == nil, chunks.seconds >= 2 { language = reading.language }
                volatile = reading.text
                send()
            } else {
                try await Task.sleep(nanoseconds: 60_000_000)
            }
        }
    }

    func append(_ pcm: Data) {
        if finished || stopRequested { return }
        chunks.append(pcm.withUnsafeBytes { raw in raw.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32_768 } })
    }

    func stop() { stopRequested = true }

    func cancel() {
        cancelled = true
        finish()
    }

    private func settle(_ text: String) {
        settled = joinTranscript(settled, text)
        volatile = ""
        send()
    }

    private func send() {
        SpeechOut.send(["type": "text", "id": id, "final": settled, "volatile": volatile])
    }

    private func fail(_ reason: String, _ detail: String) {
        if finished { return }
        log("speech: \(reason): \(detail)")
        SpeechOut.send(["type": "error", "id": id, "reason": reason, "detail": detail])
        finish()
    }

    private func finish() {
        if finished { return }
        finished = true
        SpeechOut.send(["type": "done", "id": id, "text": cancelled ? "" : joinTranscript(settled, volatile), "cancelled": cancelled])
    }
}

/// `--whisper-warm <model>`: loads the model once and exits 0. macOS compiles it for this Mac's
/// Neural Engine the first time, which takes a minute or two: done after the download, not while
/// somebody waits for their first dictation.
func runWhisperWarm(model: String) -> Never {
    Task {
        do {
            try await WhisperEngine.shared.load(model)
            exit(ExitCode.ok)
        } catch {
            log("speech: whisper didn't load: \(error)")
            exit(ExitCode.failed)
        }
    }
    dispatchMain()
}

/// `--speech-file <path> --whisper <model>`: a manual check, cut into pieces as a dictation is.
func runWhisperFile(path: String, model: String, locale: String, words: [String]) -> Never {
    Task {
        do {
            let samples = try AudioProcessor.loadAudioAsFloatArray(fromPath: path)
            try await WhisperEngine.shared.load(model)
            var chunks = WhisperChunks()
            var text = ""
            var at = 0
            while at < samples.count || chunks.hasVoice {
                let next = min(at + 1_600, samples.count)
                chunks.append(Array(samples[at ..< next]))
                at = next
                guard chunks.isComplete || at == samples.count else { continue }
                guard chunks.hasVoice else { break }
                let started = Date()
                let reading = try await WhisperEngine.shared.read(
                    chunks.close(), model: model, language: locale.isEmpty ? nil : baseLanguage(locale), words: words
                )
                log("speech: \(reading.language ?? "?") in \(String(format: "%.2f", Date().timeIntervalSince(started))) s")
                text = joinTranscript(text, reading.text)
            }
            print("[whisper] \(text)")
            exit(ExitCode.ok)
        } catch {
            log("speech: \(error)")
            exit(ExitCode.failed)
        }
    }
    dispatchMain()
}
