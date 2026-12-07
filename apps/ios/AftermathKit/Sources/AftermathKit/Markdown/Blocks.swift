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
    /// Splits `text` into blocks. Never fails: anything unrecognised is a paragraph.
    public static func blocks(_ text: String) -> [MarkdownBlock] {
        var lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")[...]
        var out: [MarkdownBlock] = []
        while let line = lines.first {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                lines.removeFirst()
                continue
            }
            if let fence = fenceOpen(trimmed) {
                lines.removeFirst()
                var body: [String] = []
                while let l = lines.first {
                    lines.removeFirst()
                    if l.trimmingCharacters(in: .whitespaces).hasPrefix(fence.marker) { break }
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
                var inner: [String] = []
                while let l = lines.first, l.trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    lines.removeFirst()
                    var s = Substring(l.trimmingCharacters(in: .whitespaces).dropFirst())
                    if s.first == " " { s = s.dropFirst() }
                    inner.append(String(s))
                }
                out.append(.quote(blocks(inner.joined(separator: "\n"))))
                continue
            }
            if trimmed.hasPrefix("|"), let next = lines.dropFirst().first, isTableDivider(next) {
                var rows: [String] = []
                while let l = lines.first, l.trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    lines.removeFirst()
                    rows.append(l.trimmingCharacters(in: .whitespaces))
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
                    if l.trimmingCharacters(in: .whitespaces).isEmpty {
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
                        else if body.lowercased().hasPrefix("[x] ") { checked = true; body = String(body.dropFirst(4)) }
                        items.append(ListItem(depth: depth, text: body, checked: checked))
                    } else if indent(l) > baseIndent, let last = items.popLast() {
                        // A continuation line of the item above.
                        lines.removeFirst()
                        items.append(ListItem(depth: last.depth, text: last.text + "\n" + l.trimmingCharacters(in: .whitespaces), checked: last.checked))
                    } else {
                        break
                    }
                }
                out.append(.list(ordered: ordered, start: start, items: items))
                continue
            }
            // A paragraph: up to a blank line or the start of another block.
            var para: [String] = [trimmed]
            lines.removeFirst()
            while let l = lines.first {
                let t = l.trimmingCharacters(in: .whitespaces)
                if t.isEmpty || fenceOpen(t) != nil || heading(t) != nil || t.hasPrefix(">") || isRule(t) || listMarker(l) != nil { break }
                para.append(t)
                lines.removeFirst()
            }
            out.append(.paragraph(para.joined(separator: "\n")))
        }
        return out
    }

    static func fenceOpen(_ t: String) -> (marker: String, language: String?)? {
        for marker in ["```", "~~~"] where t.hasPrefix(marker) {
            let lang = t.dropFirst(3).trimmingCharacters(in: .whitespaces)
            return (marker, lang.isEmpty ? nil : lang)
        }
        return nil
    }

    static func heading(_ t: String) -> MarkdownBlock? {
        let hashes = t.prefix { $0 == "#" }.count
        guard (1 ... 6).contains(hashes) else { return nil }
        let rest = t.dropFirst(hashes)
        guard rest.isEmpty || rest.first == " " else { return nil }
        return .heading(level: hashes, text: rest.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "#")).trimmingCharacters(in: .whitespaces))
    }

    static func isRule(_ t: String) -> Bool {
        let chars = t.filter { $0 != " " }
        guard chars.count >= 3, let c = chars.first, "-*_".contains(c) else { return false }
        return chars.allSatisfy { $0 == c }
    }

    static func isTableDivider(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.hasPrefix("|") && t.contains("-") && t.allSatisfy { "|-: ".contains($0) }
    }

    static func indent(_ line: String) -> Int {
        var n = 0
        for c in line {
            if c == " " { n += 1 } else if c == "\t" { n += 4 } else { break }
        }
        return n
    }

    static func listMarker(_ line: String) -> (ordered: Bool, number: Int?, rest: String)? {
        let t = line.trimmingCharacters(in: .whitespaces)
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
