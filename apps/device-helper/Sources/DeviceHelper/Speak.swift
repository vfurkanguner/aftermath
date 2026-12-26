import AVFAudio
import Foundation
import NaturalLanguage

// aftermath-device-helper --speak [--voice <id>]: reads the text on stdin aloud, then exits 0. One
// process per utterance: the desktop ends it early with SIGTERM. The text's language is detected here
// and a voice of that language reads it (SpeakPlan.swift), which `/usr/bin/say` cannot do. The text
// comes on stdin, never as an argument, and is never logged.
//
// aftermath-device-helper --voices: one JSON line, [{id, name, language, quality}], the voices
// Settings offers; quality: 1 default, 2 enhanced, 3 premium.

private func installedVoices() -> [VoiceOffer] {
    AVSpeechSynthesisVoice.speechVoices().map { voice in
        VoiceOffer(
            id: voice.identifier,
            name: voice.name,
            language: voice.language,
            quality: voice.quality.rawValue,
            novelty: voice.voiceTraits.contains(.isNoveltyVoice)
        )
    }
}

/// The language `text` is in, or nil when it can't be told.
func detectLanguage(_ text: String) -> String? {
    let recognizer = NLLanguageRecognizer()
    // Replies are short and full of English identifiers: the owner's own languages come first.
    var hints: [NLLanguage: Double] = [:]
    for tag in Locale.preferredLanguages { hints[NLLanguage(rawValue: baseLanguage(tag))] = 1 }
    recognizer.languageHints = hints
    recognizer.processString(text)
    guard let (language, confidence) = recognizer.languageHypotheses(withMaximum: 1).first, confidence >= 0.5 else { return nil }
    return language.rawValue
}

private final class SpeakEnd: NSObject, AVSpeechSynthesizerDelegate {
    func speechSynthesizer(_: AVSpeechSynthesizer, didFinish _: AVSpeechUtterance) { exit(ExitCode.ok) }
    func speechSynthesizer(_: AVSpeechSynthesizer, didCancel _: AVSpeechUtterance) { exit(ExitCode.failed) }
}

func runSpeak(voice wanted: String) -> Never {
    let text = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { exit(ExitCode.ok) }
    let language = detectLanguage(text)
    let system = language.flatMap { AVSpeechSynthesisVoice(language: $0)?.identifier }
    let chosen = chooseVoice(language: language, wanted: wanted, voices: installedVoices(), systemVoice: system)
    log("speak: \(language ?? "unknown language") with \(chosen ?? "the system voice")")
    let utterance = AVSpeechUtterance(string: text)
    if let chosen { utterance.voice = AVSpeechSynthesisVoice(identifier: chosen) }
    let synthesizer = AVSpeechSynthesizer()
    let end = SpeakEnd()
    synthesizer.delegate = end
    synthesizer.speak(utterance)
    withExtendedLifetime((synthesizer, end)) { RunLoop.main.run() }
    exit(ExitCode.failed)
}

func runVoices() -> Never {
    let list: [[String: Any]] = installedVoices().filter { !$0.novelty }.map {
        ["id": $0.id, "name": $0.name, "language": $0.language, "quality": $0.quality]
    }
    guard let line = try? JSONSerialization.data(withJSONObject: list, options: [.sortedKeys]) else { exit(ExitCode.failed) }
    FileHandle.standardOutput.write(line + Data([0x0A]))
    exit(ExitCode.ok)
}
