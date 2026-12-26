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
    /// A call, another app or a lost microphone took the audio.
    case interrupted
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
    /// Called each time `text` changed by what was heard.
    @ObservationIgnored var onWords: (() -> Void)?

    @ObservationIgnored private var tapped = false
    @ObservationIgnored private var engine = AVAudioEngine()
    @ObservationIgnored private var request: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var task: SFSpeechRecognitionTask?
    @ObservationIgnored private var recognizer: SFSpeechRecognizer?
    /// Bumped by every start and stop, so a cancelled task's late answer can't touch the next one.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var transcript = SpeechTranscript()
    @ObservationIgnored private var startedAt = Date()
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    /// Speech's "no speech detected" (kAFAssistantErrorDomain 1110) and "retry" (203): a pause,
    /// not a failure.
    private static let quietCodes: Set<Int> = [203, 1110]

    /// Starts hearing; `text` starts empty, or goes on after the words so far when `keeping`.
    func start(keeping: Bool = false) {
        stop(release: false)
        generation += 1
        let run = generation
        failure = nil
        if keeping { transcript.settle() } else { transcript = SpeechTranscript() }
        text = transcript.text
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
            tapped = true
            input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(request) { [weak self] level in
                guard let self, self.generation == run, self.listening else { return }
                self.level = level
            })
            engine.prepare()
            try engine.start()
            listening = true
            lastChange = Date()
            startedAt = Date()
            watchAudio(run)
            task = recognizer.recognitionTask(with: request, resultHandler: Self.results { [weak self] words, ended, done, error in
                guard let self, self.generation == run else { return }
                if let words {
                    self.transcript.hear(words, ended: ended, gap: Date().timeIntervalSince(self.lastChange))
                    let all = self.transcript.text
                    if all != self.text {
                        self.text = all
                        self.lastChange = Date()
                        self.onWords?()
                    }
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

    /// Drops the words heard so far.
    func forget() {
        transcript = SpeechTranscript()
        text = ""
    }

    /// Stops hearing, keeping the words. `release` gives the audio session back (dictation);
    /// voice mode keeps it between turns and releases it when it closes.
    func stop(release: Bool = true) {
        generation += 1
        task?.cancel()
        task = nil
        stopAudio(release: release)
    }

    /// Neither a call nor headphones that come or go end the recognition: without this it would
    /// look as if it still heard.
    private func watchAudio(_ run: Int) {
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let began = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue
                MainActor.assumeIsolated {
                    guard let self, self.generation == run, began else { return }
                    self.interrupted()
                }
            },
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    // The engine stopped for another microphone: hear with that one.
                    guard let self, self.generation == run, !self.engine.isRunning else { return }
                    if Date().timeIntervalSince(self.startedAt) > 1 { self.start(keeping: true) }
                    if !self.listening || !self.engine.isRunning { self.interrupted() }
                }
            },
        ]
    }

    private func interrupted() {
        stop()
        onEnd?(.interrupted)
    }

    private func stopAudio(release: Bool) {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        let wasRunning = engine.isRunning || request != nil
        if engine.isRunning { engine.stop() }
        // Only one that heard: asking an unused engine for its input opens the audio hardware for nothing.
        if tapped { engine.inputNode.removeTap(onBus: 0) }
        tapped = false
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

    private nonisolated static func results(_ apply: @escaping @MainActor (String?, Bool, Bool, NSError?) -> Void) -> (SFSpeechRecognitionResult?, Error?) -> Void {
        { result, error in
            let words = result?.bestTranscription.formattedString
            let done = error != nil || (result?.isFinal ?? false)
            let ended = result?.speechRecognitionMetadata != nil
            let failure = error as NSError?
            Task { @MainActor in apply(words, ended, done, failure) }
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
