import Foundation

/// Everything heard, from results that may only hold the latest phrase: since iOS 18 Apple's
/// recognizer starts its text over after a pause of a second or two, without a final result.
public struct SpeechTranscript: Sendable {
    /// Phrases that can't change any more.
    private var settled = ""
    /// The phrase being heard, which each result replaces.
    private var phrase = ""
    /// The recognizer said the phrase ended; the next words are usually another one.
    private var ended = false

    /// A pause this long can come before a start over.
    private static let pause: TimeInterval = 1

    public init() {}

    public var text: String { SpokenWords.join(settled, phrase) }

    /// One result: its words, whether the recognizer marked the phrase as ended, and the seconds
    /// since the words last changed.
    public mutating func hear(_ words: String, ended: Bool, gap: TimeInterval) {
        let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else {
            self.ended = self.ended || ended
            return
        }
        if SpokenWords.count(settled) > 2, continues(settled, in: words) {
            // The whole text after all, as before iOS 18.
            settled = ""
        } else if startsOver(words, gap: gap) {
            settle()
        }
        phrase = words
        self.ended = ended
    }

    /// The words so far stay as they are; what comes next goes after them.
    public mutating func settle() {
        settled = text
        phrase = ""
        ended = false
    }

    private func startsOver(_ words: String, gap: TimeInterval) -> Bool {
        guard !phrase.isEmpty else { return false }
        if ended { return !continues(phrase, in: words) }
        let before = SpokenWords.count(phrase), now = SpokenWords.count(words)
        let halved = now * 2 <= before
        if gap >= Self.pause, halved { return true }
        return !beginsAlike(phrase, words) && (halved || gap >= Self.pause && now <= before)
    }

    /// `words` is `earlier`, perhaps with a word or two heard better, and maybe more.
    private func continues(_ earlier: String, in words: String) -> Bool {
        let a = SpokenWords.list(earlier), b = SpokenWords.list(words)
        guard b.count >= a.count else { return false }
        let same = zip(a, b).filter { $0.lowercased() == $1.lowercased() }.count
        return same * 2 >= a.count
    }

    /// Their letters begin the same way, however they are cut into words.
    private func beginsAlike(_ a: String, _ b: String) -> Bool {
        let a = SpokenWords.list(a).joined().lowercased(), b = SpokenWords.list(b).joined().lowercased()
        return a.commonPrefix(with: b).count * 2 >= min(a.count, b.count)
    }
}

/// Words in any language, also those written without spaces.
enum SpokenWords {
    static func ranges(_ text: String) -> [Range<String.Index>] {
        var out: [Range<String.Index>] = []
        text.enumerateSubstrings(in: text.startIndex..., options: [.byWords, .substringNotRequired]) { _, range, _, _ in out.append(range) }
        return out
    }

    static func list(_ text: String) -> [String] { ranges(text).map { String(text[$0]) } }
    static func count(_ text: String) -> Int { ranges(text).count }

    static func join(_ a: String, _ b: String) -> String {
        guard let left = a.last, let right = b.first else { return a + b }
        return a + (needsSpace(left, right) ? " " : "") + b
    }

    static func needsSpace(_ left: Character, _ right: Character) -> Bool {
        if left.isWhitespace || right.isWhitespace || "([{“‘\"'/@#".contains(left) { return false }
        if ".,;:!?…)]}”’".contains(right) { return false }
        return !(spaceless(left) && spaceless(right))
    }

    /// Thai, Lao, Khmer, kana, Chinese characters and their punctuation.
    private static func spaceless(_ c: Character) -> Bool {
        guard let v = c.unicodeScalars.first?.value else { return false }
        return switch v {
        case 0x0E00 ... 0x0EFF, 0x1780 ... 0x17FF, 0x3000 ... 0x30FF, 0x3400 ... 0x9FFF, 0xF900 ... 0xFAFF, 0xFF00 ... 0xFF65, 0x20000 ... 0x3FFFF: true
        default: false
        }
    }
}
