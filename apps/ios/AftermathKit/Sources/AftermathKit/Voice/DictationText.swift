import Foundation

/// A message written by voice and by hand at once. What is heard replaces only its own live words;
/// what the owner types, corrects or deletes stays that way, and speech goes on after it.
public struct DictationText: Sendable {
    private let original: String
    private var chars: [Character]
    /// Which characters came from the voice: what Cancel takes out.
    private var spoken: [Bool]
    /// The live words, which the next result replaces. Empty: where the next words go.
    private var live: Range<Int>
    /// Everything heard so far, and how many of its first words are no longer live.
    private var heard = ""
    private var skip = 0
    private var touched = false

    /// `caret`: where the words go, in UTF-16 units (the end when nil).
    public init(_ text: String, caret: Int? = nil) {
        original = text
        chars = Array(text)
        spoken = Array(repeating: false, count: chars.count)
        var at = chars.count
        if let caret, caret < text.utf16.count {
            at = text.distance(from: text.startIndex, to: String.Index(utf16Offset: max(0, caret), in: text))
        }
        live = at ..< at
    }

    public var text: String { String(chars) }

    /// The message with only what was typed.
    public var withoutSpeech: String {
        guard touched else { return original }
        let left = String(zip(chars, spoken).filter { !$1 }.map(\.0))
        return left.allSatisfy(\.isWhitespace) ? "" : left
    }

    /// All that was heard since the dictation began (it only grows or is revised).
    public mutating func hear(_ all: String) {
        guard all != heard else { return }
        heard = all
        var piece = Array(fresh(all))
        if let first = piece.first, let last = piece.last {
            if live.lowerBound > 0, SpokenWords.needsSpace(chars[live.lowerBound - 1], first) { piece.insert(" ", at: 0) }
            if live.upperBound < chars.count, SpokenWords.needsSpace(last, chars[live.upperBound]) { piece.append(" ") }
        }
        chars.replaceSubrange(live, with: piece)
        spoken.replaceSubrange(live, with: Array(repeating: true, count: piece.count))
        live = live.lowerBound ..< live.lowerBound + piece.count
    }

    /// The owner changed the message by hand.
    public mutating func edit(_ text: String) {
        let new = Array(text)
        guard new != chars else { return }
        touched = true
        let (old, count) = Self.change(from: chars, to: new)
        let added = Array(new[old.lowerBound ..< old.lowerBound + count])
        let grown = count - old.count
        // A letter put into a spoken word is part of that word.
        let inWord = joins(old.lowerBound - 1, added.first) || joins(old.upperBound, added.last)
        chars = new
        spoken.replaceSubrange(old, with: Array(repeating: inWord, count: count))

        if old.upperBound <= live.lowerBound {
            live = live.lowerBound + grown ..< live.upperBound + grown
        } else if old.lowerBound > live.upperBound {
            // Text after the place the words go to.
        } else {
            // The live words are the owner's now: only words said from here on are added, after them.
            let at = old.upperBound <= live.upperBound ? live.upperBound + grown : old.lowerBound + count
            live = at ..< at
            skip = SpokenWords.count(heard)
        }
    }

    /// Where a caret (UTF-16) belongs after the text changed around it: words put at it or before it
    /// push it on.
    public static func caret(_ caret: Int, from old: String, to new: String) -> Int {
        let (range, count) = change(from: Array(old.utf16), to: Array(new.utf16))
        if caret >= range.upperBound { return caret + count - range.count }
        return min(caret, range.lowerBound + count)
    }

    /// The one stretch of `old` that differs, and how long it is in `new`.
    public static func change<T: Equatable>(from old: [T], to new: [T]) -> (Range<Int>, Int) {
        let most = min(old.count, new.count)
        var start = 0
        while start < most, old[start] == new[start] { start += 1 }
        var end = 0
        while end < most - start, old[old.count - 1 - end] == new[new.count - 1 - end] { end += 1 }
        return (start ..< old.count - end, new.count - end - start)
    }

    private func joins(_ at: Int, _ added: Character?) -> Bool {
        guard let added, !added.isWhitespace, chars.indices.contains(at) else { return false }
        return spoken[at] && !chars[at].isWhitespace
    }

    /// The words after the first `skip`.
    private func fresh(_ all: String) -> Substring {
        guard skip > 0 else { return all[...] }
        let words = SpokenWords.ranges(all)
        guard words.count > skip else { return "" }
        return all[words[skip].lowerBound...]
    }
}
