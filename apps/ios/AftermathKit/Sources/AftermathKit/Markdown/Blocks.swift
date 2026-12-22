import Foundation

/// A markdown block (iPhone spec §7.4). Inline runs (bold, code, links) are left as text for
/// `AttributedString(markdown:)` to render; tables are kept as monospaced text.
public indirect enum MarkdownBlock: Equatable, Sendable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case list(ordered: Bool, start: Int, items: [ListItem])
    case code(language: String?, text: String)
    case quote([MarkdownBlock])
    case table(String)
    case rule
}

public struct ListItem: Equatable, Sendable {
    /// 0 for a top-level item, 1 for one nested under it, …
    public let depth: Int
    public let text: String
    /// `- [ ]` / `- [x]`: nil when not a task item.
    public let checked: Bool?
}

public enum Markdown {
    /// Splits `text` into lines as zero-copy `Substring` slices, normalizing trailing `\r` without
    /// duplicating the entire string. Iterates UTF-8 bytes so CRLF (`\r\n`, a single Swift `Character`)
    /// is split accurately and without per-character grapheme breaking.
    static func splitLines(_ text: String) -> [Substring] {
        var lines: [Substring] = []
        let utf8 = text.utf8
        var start = utf8.startIndex
        var i = start
        while i < utf8.endIndex {
            if utf8[i] == 0x0A { // '\n'
                let end: String.Index
                if i > start {
                    let prev = utf8.index(before: i)
                    end = utf8[prev] == 0x0D ? prev : i // '\r'
                } else {
                    end = i
                }
                lines.append(text[start ..< end])
                i = utf8.index(after: i)
                start = i
            } else {
                i = utf8.index(after: i)
            }
        }
        let end: String.Index
        if utf8.endIndex > start {
            let prev = utf8.index(before: utf8.endIndex)
            end = utf8[prev] == 0x0D ? prev : utf8.endIndex
        } else {
            end = utf8.endIndex
        }
        lines.append(text[start ..< end])
        return lines
    }

    /// Splits a streaming markdown string into a completed block prefix (ending on a blank line
    /// outside any open code fence) and the active trailing block so streaming only re-parses the
    /// tail while completed blocks keep stable identity and cached parses.
    public static func splitStreaming(_ text: String) -> (stable: String, tail: String) {
        var openFence: Substring? = nil
        var lastBoundary: String.Index? = nil
        let utf8 = text.utf8
        var start = utf8.startIndex
        var i = start
        while i < utf8.endIndex {
            if utf8[i] == 0x0A { // '\n'
                let end: String.Index
                if i > start {
                    let prev = utf8.index(before: i)
                    end = utf8[prev] == 0x0D ? prev : i
                } else {
                    end = i
                }
                let line = trimSpaces(text[start ..< end])
                let next = utf8.index(after: i)
                if let fence = openFence {
                    if line.hasPrefix(fence) { openFence = nil }
                } else if let opened = fenceOpen(line) {
                    openFence = Substring(opened.marker)
                } else if line.isEmpty {
                    // Only split on a blank line when the following line does not continue a list.
                    let rest = text[next...]
                    let nextLf = rest.utf8.firstIndex(of: 0x0A) ?? utf8.endIndex
                    let nextLineEnd: String.Index
                    if nextLf > next {
                        let prev = utf8.index(before: nextLf)
                        nextLineEnd = utf8[prev] == 0x0D ? prev : nextLf
                    } else {
                        nextLineEnd = nextLf
                    }
                    let nextLine = text[next ..< nextLineEnd]
                    if listMarker(nextLine) == nil {
                        lastBoundary = next
                    }
                }
                i = next
                start = next
            } else {
                i = utf8.index(after: i)
            }
        }
        guard let split = lastBoundary, split > text.startIndex else {
            return ("", text)
        }
        return (String(text[..<split]), String(text[split...]))
    }

    /// Splits `text` into blocks. Never fails: anything unrecognised is a paragraph.
    public static func blocks(_ text: String) -> [MarkdownBlock] {
        var lines = splitLines(text)[...]
        var out: [MarkdownBlock] = []
        while let line = lines.first {
            let trimmed = trimSpaces(line)
            if trimmed.isEmpty {
                lines.removeFirst()
                continue
            }
            if let fence = fenceOpen(trimmed) {
                lines.removeFirst()
                var body: [Substring] = []
                while let l = lines.first {
                    lines.removeFirst()
                    if trimSpaces(l).hasPrefix(fence.marker) { break }
                    body.append(l)
                }
                out.append(.code(language: fence.language, text: body.joined(separator: "\n")))
                continue
            }
            if let h = heading(trimmed) {
                lines.removeFirst()
                out.append(h)
                continue
            }
            if isRule(trimmed) {
                lines.removeFirst()
                out.append(.rule)
                continue
            }
            if trimmed.hasPrefix(">") {
                var inner: [Substring] = []
                while let l = lines.first, trimSpaces(l).hasPrefix(">") {
                    lines.removeFirst()
                    var s = trimSpaces(l).dropFirst()
                    if s.first == " " { s = s.dropFirst() }
                    inner.append(s)
                }
                out.append(.quote(blocks(inner.joined(separator: "\n"))))
                continue
            }
            if trimmed.hasPrefix("|"), let next = lines.dropFirst().first, isTableDivider(next) {
                var rows: [Substring] = []
                while let l = lines.first, trimSpaces(l).hasPrefix("|") {
                    lines.removeFirst()
                    rows.append(trimSpaces(l))
                }
                out.append(.table(rows.joined(separator: "\n")))
                continue
            }
            if let first = listMarker(line) {
                let ordered = first.ordered
                let start = first.number ?? 1
                var items: [ListItem] = []
                let baseIndent = indent(line)
                while let l = lines.first {
                    if trimSpaces(l).isEmpty {
                        // A blank line ends the list unless another item follows.
                        if let n = lines.dropFirst().first, listMarker(n) != nil {
                            lines.removeFirst()
                            continue
                        }
                        break
                    }
                    if let m = listMarker(l) {
                        if indent(l) <= baseIndent, m.ordered != ordered, !items.isEmpty { break }
                        lines.removeFirst()
                        let depth = max(0, (indent(l) - baseIndent) / 2)
                        var body = m.rest
                        var checked: Bool?
                        if body.hasPrefix("[ ] ") { checked = false; body = String(body.dropFirst(4)) }
                        else if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") { checked = true; body = String(body.dropFirst(4)) }
                        items.append(ListItem(depth: depth, text: body, checked: checked))
                    } else if indent(l) > baseIndent, let last = items.popLast() {
                        // A continuation line of the item above.
                        lines.removeFirst()
                        items.append(ListItem(depth: last.depth, text: last.text + "\n" + String(trimSpaces(l)), checked: last.checked))
                    } else {
                        break
                    }
                }
                out.append(.list(ordered: ordered, start: start, items: items))
                continue
            }
            // A paragraph: up to a blank line or the start of another block.
            var para: [Substring] = [trimmed]
            lines.removeFirst()
            while let l = lines.first {
                let t = trimSpaces(l)
                if t.isEmpty || fenceOpen(t) != nil || heading(t) != nil || t.hasPrefix(">") || isRule(t) || listMarker(l) != nil { break }
                para.append(t)
                lines.removeFirst()
            }
            out.append(.paragraph(para.joined(separator: "\n")))
        }
        return out
    }

    static func trimSpaces(_ s: Substring) -> Substring {
        var lo = s.startIndex
        var hi = s.endIndex
        while lo < hi, s[lo].isWhitespace { lo = s.index(after: lo) }
        while hi > lo {
            let prev = s.index(before: hi)
            if s[prev].isWhitespace { hi = prev } else { break }
        }
        return s[lo ..< hi]
    }

    static func fenceOpen(_ t: Substring) -> (marker: String, language: String?)? {
        for marker in ["```", "~~~"] where t.hasPrefix(marker) {
            let lang = trimSpaces(t.dropFirst(3))
            return (marker, lang.isEmpty ? nil : String(lang))
        }
        return nil
    }

    static func heading(_ t: Substring) -> MarkdownBlock? {
        let hashes = t.prefix { $0 == "#" }.count
        guard (1 ... 6).contains(hashes) else { return nil }
        let rest = t.dropFirst(hashes)
        guard rest.isEmpty || rest.first == " " else { return nil }
        var body = trimSpaces(rest)
        while body.last == "#" { body = body.dropLast() }
        while body.first == "#" { body = body.dropFirst() }
        return .heading(level: hashes, text: String(trimSpaces(body)))
    }

    static func isRule(_ t: Substring) -> Bool {
        var count = 0
        var char: Character? = nil
        for c in t {
            if c == " " { continue }
            if let existing = char {
                if c != existing { return false }
            } else {
                guard c == "-" || c == "*" || c == "_" else { return false }
                char = c
            }
            count += 1
        }
        return count >= 3
    }

    static func isTableDivider(_ line: Substring) -> Bool {
        let t = trimSpaces(line)
        guard t.hasPrefix("|") else { return false }
        var hasDash = false
        for c in t {
            if c == "-" { hasDash = true }
            else if c != "|" && c != ":" && c != " " { return false }
        }
        return hasDash
    }

    static func indent(_ line: Substring) -> Int {
        var n = 0
        for c in line {
            if c == " " { n += 1 } else if c == "\t" { n += 4 } else { break }
        }
        return n
    }

    static func listMarker(_ line: Substring) -> (ordered: Bool, number: Int?, rest: String)? {
        let t = trimSpaces(line)
        for bullet in ["- ", "* ", "+ "] where t.hasPrefix(bullet) {
            return (false, nil, String(t.dropFirst(2)))
        }
        let digits = t.prefix { $0.isASCII && $0.isNumber }
        guard !digits.isEmpty, digits.count <= 9 else { return nil }
        let after = t.dropFirst(digits.count)
        guard after.hasPrefix(". ") || after.hasPrefix(") ") else { return nil }
        return (true, Int(digits), String(after.dropFirst(2)))
    }
}
