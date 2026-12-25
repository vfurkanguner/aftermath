// How a Whisper dictation's audio is cut into pieces, and what of its output is kept. Pure (no
// WhisperKit), so it is unit-tested (Tests/DeviceHelperTests).

import Foundation

/// The audio of the piece being spoken now (16 kHz mono).
///
/// Whisper reads at most 30 s at once and invents text for silence, so: a piece holds speech only
/// (silence before it is dropped, a piece without voice is never read), and it closes at a pause
/// once it is long enough, or before it would grow past what Whisper reads.
struct WhisperChunks {
    static let sampleRate = 16_000
    /// The level is judged per 50 ms.
    static let frame = sampleRate / 20
    /// Kept before the first voice, so its first sound isn't cut.
    static let lead = sampleRate / 2
    /// Quieter than this is silence whatever the room.
    static let minimumLevel: Float = 0.005
    /// Voice is this much louder than the room.
    static let voiceRatio: Float = 2.5
    /// Voice frames that make speech: a click or a cough is shorter.
    static let minimumVoiced = 4

    private(set) var samples: [Float] = []
    /// There is speech in the piece.
    var hasVoice: Bool { voiced >= Self.minimumVoiced }
    /// Speech came since `snapshot()`: the text read then is out of date.
    private(set) var voiceSinceSnapshot = false

    private var partial: [Float] = []
    private var voiced = 0
    private var quietFrames = 0
    /// The room's own level: falls fast to a quieter one, rises slowly to a louder one, and slower
    /// still while there is voice (someone talking without a pause is not the room).
    private var floor: Float = 0.002

    var seconds: Double { Double(samples.count) / Double(Self.sampleRate) }
    var pause: Double { Double(quietFrames * Self.frame) / Double(Self.sampleRate) }

    /// Complete: the speaker paused, or it nears 30 s. A long piece closes at a shorter pause.
    var isComplete: Bool {
        guard hasVoice else { return false }
        if seconds >= 27 { return true }
        return seconds >= 15 ? pause >= 0.3 : seconds >= 6 && pause >= 0.7
    }

    mutating func append(_ new: [Float]) {
        partial += new
        while partial.count >= Self.frame {
            let frame = Array(partial.prefix(Self.frame))
            partial.removeFirst(Self.frame)
            take(frame)
        }
    }

    private mutating func take(_ frame: [Float]) {
        let level = (frame.reduce(Float(0)) { $0 + $1 * $1 } / Float(frame.count)).squareRoot()
        let isVoice = level >= max(Self.minimumLevel, floor * Self.voiceRatio)
        floor += (level - floor) * (level < floor ? 0.5 : isVoice ? 0.002 : 0.0125)
        samples += frame
        if isVoice {
            voiced += 1
            quietFrames = 0
            voiceSinceSnapshot = true
        } else {
            quietFrames += 1
            if !hasVoice {
                // A sound too short for speech, then quiet: start over.
                if quietFrames >= 10 { voiced = 0 }
                if voiced == 0, samples.count > Self.lead { samples.removeFirst(samples.count - Self.lead) }
            }
        }
    }

    /// The piece so far, to be read while the speaker goes on.
    mutating func snapshot() -> [Float] {
        voiceSinceSnapshot = false
        return samples
    }

    /// Ends the piece; the next audio starts a new one (the room's level is kept).
    mutating func close() -> [Float] {
        let piece = samples
        samples = []
        voiced = 0
        quietFrames = 0
        voiceSinceSnapshot = false
        return piece
    }
}

/// Whisper's text as it is shown: trimmed, and without its notes on sounds ("[MUSIC]", "(gülüşmeler)")
/// when a note is all there is.
func whisperText(_ raw: String) -> String {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let isNote = (text.hasPrefix("[") && text.hasSuffix("]")) || (text.hasPrefix("(") && text.hasSuffix(")")) || (text.hasPrefix("*") && text.hasSuffix("*"))
    return isNote ? "" : text
}

/// The language to read in, from Whisper's guess (`probabilities`, by language code): only one the
/// owner uses (`preferred`, BCP-47), so a short "tamam" is never read as Malay. nil without any.
func spokenLanguage(_ probabilities: [String: Float], preferred: [String]) -> String? {
    var best: (language: String, probability: Float)?
    for tag in preferred {
        let language = baseLanguage(tag)
        guard let probability = probabilities[language], probability > (best?.probability ?? -.infinity) else { continue }
        best = (language, probability)
    }
    return best?.language
}
