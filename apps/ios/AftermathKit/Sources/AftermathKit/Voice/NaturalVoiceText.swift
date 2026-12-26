import Foundation

/// Words made ready for the natural voice: pieces it can say in one go, in the letters it knows.
public enum NaturalVoiceText {
    /// The languages Supertonic 3 speaks.
    public static let languages: Set<String> = [
        "en", "ko", "ja", "ar", "bg", "cs", "da", "de", "el", "es", "et", "fi", "fr", "hi", "hr", "hu", "id", "it",
        "lt", "lv", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi",
    ]

    /// The language's code when the voice speaks it ("tr-TR" → "tr").
    public static func code(_ language: String) -> String? {
        let code = String(language.prefix { $0 != "-" && $0 != "_" }).lowercased()
        return languages.contains(code) ? code : nil
    }

    /// An answer as it is read aloud: its words without the markup, code and tables left out.
    public static func spoken(_ markdown: String) -> String {
        func words(_ text: String) -> String {
            let parsed = try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
            let plain = parsed.map { String($0.characters) } ?? text
            return plain.replacingOccurrences(of: #"https?://\S+"#, with: "", options: .regularExpression)
        }
        func lines(_ blocks: [MarkdownBlock]) -> [String] {
            blocks.flatMap { block -> [String] in
                switch block {
                case let .heading(_, text), let .paragraph(text): [words(text)]
                case let .list(_, _, items): items.map { words($0.text) }
                case let .quote(blocks): lines(blocks)
                case .code, .table, .rule: []
                }
            }
        }
        return lines(Markdown.blocks(markdown)).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    /// Longest piece, in characters (its words stay whole up to here).
    static let longest = 110

    /// `text` in pieces of whole sentences where they fit, else split at a comma or a space.
    public static func pieces(_ text: String, language: String) -> [String] {
        var out: [String] = []
        for line in text.split(whereSeparator: \.isNewline) {
            var piece = ""
            line.enumerateSubstrings(in: line.startIndex..., options: [.bySentences, .localized]) { sentence, _, _, _ in
                guard let sentence = sentence?.trimmingCharacters(in: .whitespacesAndNewlines), !sentence.isEmpty else { return }
                if fits(piece.isEmpty ? sentence : piece + " " + sentence, language) {
                    piece += piece.isEmpty ? sentence : " " + sentence
                } else {
                    if !piece.isEmpty { out.append(piece) }
                    var parts = split(sentence, language)
                    piece = parts.popLast() ?? ""
                    out += parts
                }
            }
            if !piece.isEmpty { out.append(piece) }
        }
        return out.filter { $0.contains { $0.isLetter || $0.isNumber } }
    }

    private static func fits(_ text: String, _ language: String) -> Bool {
        text.count <= longest && tagged(text, language: language).unicodeScalars.count <= 128
    }

    private static func split(_ text: String, _ language: String) -> [String] {
        if fits(text, language) { return [text] }
        guard let (a, b) = halves(text) else { return [text] }
        return split(a, language) + split(b, language)
    }

    /// Two parts, cut at the comma nearest the middle, else the space there, else in the middle.
    static func halves(_ text: String) -> (String, String)? {
        let chars = Array(text)
        guard chars.count > 1 else { return nil }
        let middle = chars.count / 2
        func nearest(_ where: (Int) -> Bool, within: Int) -> Int? {
            (1 ..< chars.count).filter { `where`($0) && abs($0 - middle) <= within }.min { abs($0 - middle) < abs($1 - middle) }
        }
        let cut = nearest({ chars[$0].isWhitespace && ",;:".contains(chars[$0 - 1]) }, within: chars.count / 3)
            ?? nearest({ chars[$0].isWhitespace }, within: chars.count) ?? middle
        let a = String(chars[..<cut]).trimmingCharacters(in: .whitespaces), b = String(chars[cut...]).trimmingCharacters(in: .whitespaces)
        return a.isEmpty || b.isEmpty ? nil : (a, b)
    }

    /// As the model reads it: letters and their marks apart, plain punctuation, no emoji, and an end.
    static func tagged(_ text: String, language: String) -> String {
        var s = String(String.UnicodeScalarView(text.decomposedStringWithCompatibilityMapping.unicodeScalars.filter {
            !($0.properties.isEmojiPresentation || $0.value == 0xFE0F || $0.value == 0x200D)
        }))
        for (old, new) in [
            ("–", "-"), ("—", "-"), ("\u{2011}", "-"), ("_", " "), ("“", "\""), ("”", "\""), ("‘", "'"), ("’", "'"), ("´", "'"), ("`", "'"),
            ("[", " "), ("]", " "), ("|", " "), ("/", " "), ("#", " "), ("→", " "), ("←", " "), ("\\", " "), ("*", " "), ("•", " "),
        ] { s = s.replacingOccurrences(of: old, with: new) }
        s = s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        for mark in [",", ".", "!", "?", ";", ":"] { s = s.replacingOccurrences(of: " " + mark, with: mark) }
        if let last = s.last, !".!?;:,'\")}…".contains(last) { s += "." }
        return "<\(language)>\(s)</\(language)>"
    }
}
