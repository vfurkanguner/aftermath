@testable import DeviceHelper
import Testing

@Suite("A Whisper dictation's audio in pieces")
struct WhisperChunksTests {
    /// Plain values: a failure must not print the audio.
    private func expect(_ holds: Bool, at: SourceLocation = #_sourceLocation) {
        #expect(holds, sourceLocation: at)
    }

    private func sound(_ seconds: Double, level: Float) -> [Float] {
        (0 ..< Int(seconds * 16_000)).map { $0 % 2 == 0 ? level : -level }
    }

    @Test("silence is never read, and doesn't pile up")
    func silence() {
        var chunks = WhisperChunks()
        chunks.append(sound(20, level: 0.001))
        expect(!chunks.hasVoice)
        expect(!chunks.isComplete)
        expect(chunks.seconds <= 0.5)
    }

    @Test("a click is not speech")
    func click() {
        var chunks = WhisperChunks()
        for _ in 0 ..< 10 {
            chunks.append(sound(0.05, level: 0.3))
            chunks.append(sound(1, level: 0.001))
        }
        expect(!chunks.hasVoice)
    }

    @Test("a short sentence stays open at a pause; a long enough one closes there")
    func pauses() {
        var chunks = WhisperChunks()
        chunks.append(sound(2, level: 0.1))
        chunks.append(sound(1, level: 0.001))
        expect(chunks.hasVoice)
        expect(!chunks.isComplete)
        chunks.append(sound(3, level: 0.1))
        expect(!chunks.isComplete)
        chunks.append(sound(0.8, level: 0.001))
        expect(chunks.isComplete)
        expect(chunks.close().count == Int(6.8 * 16_000))
        expect(!chunks.hasVoice)
        expect(chunks.samples.isEmpty)
    }

    @Test("speech without a pause closes before Whisper's 30 seconds")
    func long() {
        var chunks = WhisperChunks()
        var spoken = 0.0
        while !chunks.isComplete, spoken < 40 {
            chunks.append(sound(0.15, level: 0.1))
            chunks.append(sound(0.05, level: 0.001))
            spoken += 0.2
        }
        #expect(spoken < 28)
    }

    @Test("text read while speaking is out of date only once more is said")
    func snapshot() {
        var chunks = WhisperChunks()
        chunks.append(sound(1, level: 0.1))
        _ = chunks.snapshot()
        chunks.append(sound(1, level: 0.001))
        expect(!chunks.voiceSinceSnapshot)
        chunks.append(sound(0.2, level: 0.1))
        expect(chunks.voiceSinceSnapshot)
    }

    @Test("a note on a sound is no text")
    func notes() {
        #expect(whisperText(" [BLANK_AUDIO] ") == "")
        #expect(whisperText("(müzik)") == "")
        #expect(whisperText(" Testleri çalıştır (hepsini). ") == "Testleri çalıştır (hepsini).")
    }

    @Test("the language is one of the owner's")
    func language() {
        #expect(spokenLanguage(["ms": -0.1, "tr": -1.2, "en": -4], preferred: ["en-TR", "tr-TR"]) == "tr")
        #expect(spokenLanguage(["ms": -0.1], preferred: ["en-TR"]) == nil)
    }
}
