import AftermathKit
import AVFoundation
import SwiftUI

/// Reads the agent's answer aloud; `speaking` while it does. In the natural voice picked, piece by
/// piece as each is made; in the iPhone's own for a language that voice does not speak, or when it
/// cannot.
@MainActor
@Observable
final class AnswerSpeaker: NSObject, AVSpeechSynthesizerDelegate {
    private(set) var speaking = false
    @ObservationIgnored private let synth = AVSpeechSynthesizer()
    @ObservationIgnored private var finished: (() -> Void)?
    @ObservationIgnored private var making: Task<Void, Never>?
    @ObservationIgnored private var player: PiecePlayer?
    /// The one being said: an earlier one may still tell its end.
    @ObservationIgnored private var saying: ObjectIdentifier?

    override init() {
        super.init()
        synth.delegate = self
    }

    func speak(_ text: String, then: @escaping () -> Void) {
        stop()
        let words = NaturalVoiceText.spoken(text)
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
        let language = VoiceChoice.language(of: words, else: VoiceLanguage.current)
        guard let voice = ReadingVoice.shared.natural, let code = NaturalVoiceText.code(language) else {
            speakPlain(words, language)
            return
        }
        making = Task { await speakNatural(words, language: language, code: code, voice: voice) }
    }

    private func speakNatural(_ words: String, language: String, code: String, voice: String) async {
        var pieces = NaturalVoiceText.pieces(words, language: code)[...]
        let say = await ReadingVoice.shared.say()
        guard !Task.isCancelled else { return }
        if let say, let player = PiecePlayer() {
            self.player = player
            do {
                while let piece = pieces.first {
                    let sound = try await say(piece, code, voice)
                    guard !Task.isCancelled else { return }
                    try player.add(sound)
                    pieces.removeFirst()
                    // Two pieces ahead is enough.
                    await player.waitUntil(left: 2)
                    guard !Task.isCancelled else { return }
                }
            } catch {
                guard !Task.isCancelled else { return }
                VoiceSupport.log.error("natural voice stopped: \(error.localizedDescription, privacy: .public)")
            }
            await player.waitUntil(left: 0)
            guard !Task.isCancelled else { return }
            player.stop()
            self.player = nil
        }
        making = nil
        // What is left, if anything, in the iPhone's voice.
        if pieces.isEmpty { done() } else { speakPlain(pieces.joined(separator: " "), language) }
    }

    private func speakPlain(_ words: String, _ language: String) {
        let utterance = AVSpeechUtterance(string: words)
        utterance.voice = Self.voice(language)
        saying = ObjectIdentifier(utterance)
        synth.speak(utterance)
    }

    /// The best voice on the iPhone for a language.
    private static func voice(_ language: String) -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix(language.prefix { $0 != "-" } + "-") && !$0.voiceTraits.contains(.isNoveltyVoice) }
        let best = voices.map(\.quality.rawValue).max() ?? 0
        guard best > AVSpeechSynthesisVoiceQuality.default.rawValue else { return AVSpeechSynthesisVoice(language: language) }
        let good = voices.filter { $0.quality.rawValue == best }
        return good.first { $0.language == language } ?? good.first
    }

    func stop() {
        finished = nil
        making?.cancel()
        making = nil
        player?.stop()
        player = nil
        saying = nil
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        speaking = false
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let ended = ObjectIdentifier(utterance)
        Task { @MainActor in
            guard self.saying == ended else { return }
            self.saying = nil
            self.done()
        }
    }

    private func done() {
        speaking = false
        let then = finished
        finished = nil
        then?()
    }
}

/// Plays pieces of sound one after another, through a headphone change or a phone call too.
@MainActor
private final class PiecePlayer {
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format: AVAudioFormat
    private var left = 0
    private var dead = false
    private var interrupted = false
    /// Sound handed over and not yet played, by the clock: an end the system never tells is not
    /// waited for.
    private var owed: TimeInterval = 0
    private struct Silent: LocalizedError { var errorDescription: String? { "the sound did not come back" } }
    private var watches: [NSObjectProtocol] = []

    init?() {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 1) else { return nil }
        self.format = format
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        do { try engine.start() } catch { return nil }
        node.play()
        let center = NotificationCenter.default
        watches = [
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.resume() }
            },
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let ended = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.ended.rawValue
                MainActor.assumeIsolated {
                    self?.interrupted = !ended
                    if ended { self?.resume() }
                }
            },
            // Not every interruption tells its end.
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.interrupted = false
                    self?.resume()
                }
            },
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.dead = true }
            },
        ]
    }

    func add(_ sound: [Float]) throws {
        if dead { throw Silent() }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(max(sound.count, 1))), let to = buffer.floatChannelData?[0] else { return }
        for (i, sample) in sound.enumerated() { to[i] = sample }
        buffer.frameLength = AVAudioFrameCount(sound.count)
        guard buffer.frameLength > 0 else { return }
        left += 1
        owed += Double(sound.count) / format.sampleRate
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in self?.left -= 1 }
        }
    }

    /// Until at most `left` pieces are still to be heard.
    func waitUntil(left most: Int) async {
        while left > most, !dead, !Task.isCancelled {
            let began = Date()
            try? await Task.sleep(for: .milliseconds(60))
            if !interrupted { owed -= min(Date().timeIntervalSince(began), 1) }
            if owed < -3 {
                VoiceSupport.log.error("the end of the sound was never told")
                dead = true
            }
        }
        if left == 0 { owed = 0 }
    }

    private func resume() {
        guard !engine.isRunning else { return }
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            try engine.start()
            node.play()
        } catch {
            VoiceSupport.log.error("sound not resumed: \(error.localizedDescription, privacy: .public)")
            // Nothing more will be heard here: what waits for it goes on.
            dead = true
        }
    }

    func stop() {
        for watch in watches { NotificationCenter.default.removeObserver(watch) }
        watches = []
        node.stop()
        engine.stop()
    }
}
