import AVFoundation
import Observation
import Speech

/// Voice on the phone (Calm card 4c): Apple Speech turns what the owner says into a message's
/// words, sent as a normal message; `AVSpeechSynthesizer` reads the agent's answer back. Nothing
/// leaves the phone except the text that is sent, as typed text would.
enum VoiceSupport {
    /// The capability flag: off hides the composer's voice button and mic (dictation).
    static let enabled = true

    /// Whether speech can be heard here now: the flag, and a recognizer for the phone's language.
    @MainActor static var available: Bool {
        enabled && (SFSpeechRecognizer()?.isAvailable ?? false)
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

    @ObservationIgnored private let engine = AVAudioEngine()
    @ObservationIgnored private var request: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var task: SFSpeechRecognitionTask?
    @ObservationIgnored private let recognizer = SFSpeechRecognizer()
    /// Bumped by every start and stop, so a cancelled task's late answer can't touch the next one.
    @ObservationIgnored private var generation = 0

    /// Starts hearing; `text` starts empty.
    func start() {
        stop()
        generation += 1
        let run = generation
        failure = nil
        text = ""
        guard let recognizer, recognizer.isAvailable else {
            failure = "Speech recognition isn't available right now."
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            self.request = request
            let input = engine.inputNode
            input.removeTap(onBus: 0)
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0), block: Self.tap(request) { [weak self] level in
                guard let self, self.generation == run, self.listening else { return }
                self.level = level
            })
            engine.prepare()
            try engine.start()
            listening = true
            lastChange = Date()
            task = recognizer.recognitionTask(with: request, resultHandler: Self.results { [weak self] words, done in
                guard let self, self.generation == run else { return }
                if let words, words != self.text {
                    self.text = words
                    self.lastChange = Date()
                }
                if done { self.stopAudio() }
            })
        } catch {
            failure = error.localizedDescription
            stop()
        }
    }

    /// Stops hearing, keeping the words.
    func stop() {
        generation += 1
        task?.cancel()
        task = nil
        stopAudio()
    }

    private func stopAudio() {
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        request = nil
        listening = false
        level = 0
    }

    // Built outside the main actor: Speech and the audio engine call these on their own threads.

    private nonisolated static func tap(_ request: SFSpeechAudioBufferRecognitionRequest, level: @escaping @MainActor (Double) -> Void) -> AVAudioNodeTapBlock {
        { buffer, _ in
            request.append(buffer)
            let value = rms(buffer)
            Task { @MainActor in level(value) }
        }
    }

    private nonisolated static func results(_ apply: @escaping @MainActor (String?, Bool) -> Void) -> (SFSpeechRecognitionResult?, Error?) -> Void {
        { result, error in
            let words = result?.bestTranscription.formattedString
            let done = error != nil || (result?.isFinal ?? false)
            Task { @MainActor in apply(words, done) }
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
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try? AVAudioSession.sharedInstance().setActive(true)
        finished = then
        speaking = true
        synth.speak(AVSpeechUtterance(string: words))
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
