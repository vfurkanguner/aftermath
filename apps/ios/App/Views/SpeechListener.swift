import AftermathKit
import AVFoundation
import Observation
import os
import Speech

/// Voice on the phone (Calm card 4c): Apple Speech turns what the owner says into a message's
/// words, sent as a normal message; `AVSpeechSynthesizer` reads the agent's answer back. Audio is
/// recognised on the phone when its recognizer supports that (`requiresOnDeviceRecognition`);
/// otherwise Apple's speech service hears it, as with the keyboard's own dictation.
enum VoiceSupport {
    /// The capability flag: off hides the composer's voice button and mic (dictation).
    static let enabled = true

    /// Whether speech can be heard here: the flag, and any language at all. One that can't be heard
    /// right now says so in voice mode, where another can be picked.
    @MainActor static var available: Bool {
        enabled && !VoiceLanguage.all.isEmpty
    }

    /// Asks for speech recognition and the microphone (once; later calls answer at once).
    static func authorize() async -> Bool {
        let speech = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
        guard speech else { return false }
        return await AVAudioApplication.requestRecordPermission()
    }

    static let deniedText = "Allow the microphone and speech recognition for Aftermath in iOS Settings."

    static let log = Logger(subsystem: "ai.aftermath.ios", category: "voice")

    /// Gives the audio session back (other apps' audio resumes). While I/O still drains the
    /// session is busy: it is tried again shortly, unless `stillFree` says someone took it since.
    @MainActor static func releaseAudio(stillFree: @escaping @MainActor () -> Bool = { true }, retries: Int = 3) {
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch let error as NSError where error.code == AVAudioSession.ErrorCode.isBusy.rawValue && retries > 0 {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(300))
                if stillFree() { releaseAudio(stillFree: stillFree, retries: retries - 1) }
            }
        } catch {
            log.error("audio session not released: \(error.localizedDescription, privacy: .public)")
        }
    }
}

/// The language spoken in voice mode and dictation: one picked, or the first of the iPhone's own
/// languages that Speech hears. (Speech by itself takes the app's language, which is English.)
enum VoiceLanguage {
    static let key = "AftermathVoiceLanguage"

    private static let locales = SFSpeechRecognizer.supportedLocales()

    static let all: [String] = locales
        .map { $0.identifier(.bcp47) }
        .sorted { name($0).localizedCaseInsensitiveCompare(name($1)) == .orderedAscending }

    static var current: String {
        if let picked = UserDefaults.standard.string(forKey: key), all.contains(picked) { return picked }
        return VoiceChoice.first(of: Locale.preferredLanguages, in: all) ?? "en-US"
    }

    /// The iPhone's own languages first, then the rest.
    static var near: [String] { VoiceChoice.near(Locale.preferredLanguages, in: all, with: current) }

    /// In its own words: "Türkçe", "English (United States)" where a language has several.
    static func name(_ id: String) -> String {
        let locale = Locale(identifier: id)
        let several = locales.filter { $0.language.languageCode == locale.language.languageCode }.count > 1
        let code = several ? id : (locale.language.languageCode?.identifier ?? id)
        let name = locale.localizedString(forIdentifier: code) ?? id
        return name.prefix(1).uppercased(with: locale) + name.dropFirst()
    }

    /// "TR", for the button.
    static func short(_ id: String) -> String { id.prefix { $0 != "-" }.uppercased() }
}

/// How a recognition run ended on its own (not by `stop()`).
enum SpeechEnd: Equatable {
    /// Final words, or a pause the recognizer gave up on (no speech): hear again.
    case finished
    /// A real error, also in `failure`.
    case failed
}

/// Live dictation: the words heard so far, the voice's level (0…1) and when the words last
/// changed (voice mode sends after a pause).
@MainActor
@Observable
final class SpeechListener {
    private(set) var text = ""
    private(set) var level: Double = 0
    private(set) var listening = false
    private(set) var lastChange = Date()
    private(set) var failure: String?
    /// Called once when a run ends on its own (an error, a final result, a timeout).
    @ObservationIgnored var onEnd: ((SpeechEnd) -> Void)?

    @ObservationIgnored private var engine = AVAudioEngine()
    @ObservationIgnored private var request: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var task: SFSpeechRecognitionTask?
    @ObservationIgnored private var recognizer: SFSpeechRecognizer?
    /// Bumped by every start and stop, so a cancelled task's late answer can't touch the next one.
    @ObservationIgnored private var generation = 0

    /// Speech's "no speech detected" (kAFAssistantErrorDomain 1110) and "retry" (203): a pause,
    /// not a failure.
    private static let quietCodes: Set<Int> = [203, 1110]

    /// Starts hearing; `text` starts empty.
    func start() {
        stop(release: false)
        generation += 1
        let run = generation
        failure = nil
        text = ""
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: VoiceLanguage.current))
        self.recognizer = recognizer
        guard let recognizer, recognizer.isAvailable else {
            failure = "Speech recognition isn't available right now."
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            // A new one each run: an engine keeps the microphone's format from before (another route,
            // the answer just read aloud), and a tap with a wrong format stops the app.
            engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard session.isInputAvailable, format.sampleRate > 0, format.channelCount > 0, format.sampleRate == input.inputFormat(forBus: 0).sampleRate else {
                failure = "The microphone isn't available right now."
                stop()
                VoiceSupport.releaseAudio()
                return
            }
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
            self.request = request
            input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(request) { [weak self] level in
                guard let self, self.generation == run, self.listening else { return }
                self.level = level
            })
            engine.prepare()
            try engine.start()
            listening = true
            lastChange = Date()
            task = recognizer.recognitionTask(with: request, resultHandler: Self.results { [weak self] words, done, error in
                guard let self, self.generation == run else { return }
                if let words, words != self.text {
                    self.text = words
                    self.lastChange = Date()
                }
                guard done else { return }
                self.generation += 1
                self.task = nil
                self.stopAudio(release: false)
                if let error, !Self.quietCodes.contains(error.code) {
                    self.failure = error.localizedDescription
                    self.onEnd?(.failed)
                } else {
                    self.onEnd?(.finished)
                }
            })
        } catch {
            failure = error.localizedDescription
            stop()
        }
    }

    /// Stops hearing, keeping the words. `release` gives the audio session back (dictation);
    /// voice mode keeps it between turns and releases it when it closes.
    func stop(release: Bool = true) {
        generation += 1
        task?.cancel()
        task = nil
        stopAudio(release: release)
    }

    private func stopAudio(release: Bool) {
        let wasRunning = engine.isRunning || request != nil
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        request = nil
        listening = false
        level = 0
        if release, wasRunning {
            let run = generation
            VoiceSupport.releaseAudio { [weak self] in
                guard let self else { return true }
                return self.generation == run && !self.listening
            }
        }
    }

    // Built outside the main actor: Speech and the audio engine call these on their own threads.

    private nonisolated static func tap(_ request: SFSpeechAudioBufferRecognitionRequest, level: @escaping @MainActor (Double) -> Void) -> AVAudioNodeTapBlock {
        { buffer, _ in
            request.append(buffer)
            let value = rms(buffer)
            Task { @MainActor in level(value) }
        }
    }

    private nonisolated static func results(_ apply: @escaping @MainActor (String?, Bool, NSError?) -> Void) -> (SFSpeechRecognitionResult?, Error?) -> Void {
        { result, error in
            let words = result?.bestTranscription.formattedString
            let done = error != nil || (result?.isFinal ?? false)
            let failure = error as NSError?
            Task { @MainActor in apply(words, done, failure) }
        }
    }

    /// The buffer's loudness, 0…1 (speech sits around the middle).
    private nonisolated static func rms(_ buffer: AVAudioPCMBuffer) -> Double {
        guard let data = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        let n = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0 ..< n { sum += data[i] * data[i] }
        let rms = (sum / Float(n)).squareRoot()
        return Double(min(max(rms * 12, 0), 1))
    }
}

/// Reads the agent's answer aloud; `speaking` while it does.
@MainActor
@Observable
final class AnswerSpeaker: NSObject, AVSpeechSynthesizerDelegate {
    private(set) var speaking = false
    @ObservationIgnored private let synth = AVSpeechSynthesizer()
    @ObservationIgnored private var finished: (() -> Void)?

    override init() {
        super.init()
        synth.delegate = self
    }

    func speak(_ text: String, then: @escaping () -> Void) {
        stop()
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { then(); return }
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            // The synthesizer still speaks on the session as it is.
            VoiceSupport.log.error("audio session not set for speech: \(error.localizedDescription, privacy: .public)")
        }
        finished = then
        speaking = true
        let utterance = AVSpeechUtterance(string: words)
        utterance.voice = Self.voice(for: words)
        synth.speak(utterance)
    }

    /// A voice for the language the answer is written in (the voice language when that is unclear),
    /// the best one on the iPhone.
    private static func voice(for words: String) -> AVSpeechSynthesisVoice? {
        let spoken = VoiceLanguage.current
        let written = VoiceChoice.language(of: words, else: spoken)
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix(written.prefix { $0 != "-" } + "-") && !$0.voiceTraits.contains(.isNoveltyVoice) }
        let best = voices.map(\.quality.rawValue).max() ?? 0
        guard best > AVSpeechSynthesisVoiceQuality.default.rawValue else { return AVSpeechSynthesisVoice(language: written) }
        let good = voices.filter { $0.quality.rawValue == best }
        return good.first { $0.language == written } ?? good.first
    }

    func stop() {
        finished = nil
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        speaking = false
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.done() }
    }

    private func done() {
        speaking = false
        let then = finished
        finished = nil
        then?()
    }
}
