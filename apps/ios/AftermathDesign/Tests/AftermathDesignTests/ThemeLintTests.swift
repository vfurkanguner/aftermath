import Foundation
import XCTest

/// The lint over the app, its widgets and what they share (the desktop's `token-check.test.ts`, for SwiftUI): no raw colour,
/// no system colour, no literal length, no glyph outside `Icon`. Everything goes through `Theme` and
/// `Icon` (`AftermathDesign`).
///
/// SF Symbols: the app draws none. The system still draws its own in places it owns (the back
/// chevron, a `Menu`'s checkmarks, the share sheet, a `Toggle`), which no view names.
final class ThemeLintTests: XCTestCase {
    static let ios = IconTests.repo.appendingPathComponent("apps/ios")
    static let folders = ["App", "Shared", "Widgets"]

    /// What a view may not write, and what to write instead.
    static let rules: [(pattern: String, why: String)] = [
        // Colours
        (#"Color\(\s*(red|hue|white|\.sRGB|\.displayP3)"#, "a raw colour: use a Theme colour"),
        (#"UIColor\(\s*(red|hue|white)"#, "a raw colour: use a Theme colour"),
        (#"0x[0-9A-Fa-f]{6}\b"#, "a hex colour: use a Theme colour"),
        (##""#[0-9A-Fa-f]{3,8}""##, "a hex colour: use a Theme colour"),
        (#"(Color|UIColor)\.(red|orange|yellow|green|mint|teal|cyan|blue|indigo|purple|pink|brown|gray|grey|black|white|accentColor|primary|secondary)\b"#, "a system colour: use a Theme colour"),
        (#"(foregroundStyle|foregroundColor|tint|fill|background|stroke|strokeBorder)\(\s*\.(red|orange|yellow|green|mint|teal|cyan|blue|indigo|purple|pink|brown|gray|black|white|primary|secondary|tertiary|quaternary)\b"#, "a system colour: use a Theme colour"),
        (#"Color\(\s*\.(secondarySystem|systemBackground|systemFill|secondarySystemFill|label)"#, "a system colour: use a Theme colour"),
        (#"\.opacity\(\s*0?\.\d"#, "a literal opacity: use a Theme colour (bg/border tones, selection)"),
        // Lengths
        (#"spacing:\s*(?!0(?![.\d]))\d"#, "a literal spacing: use Theme.Space"),
        (#"\.padding\([^)]*\b(?!0(?![.\d]))\d"#, "a literal padding: use Theme.Space"),
        (#"cornerRadius:\s*(?!0(?![.\d]))\d"#, "a literal radius: use Theme.Radius"),
        (#"(width|height|maxWidth|maxHeight|minWidth|minHeight|minLength|lineWidth):\s*(?!0(?![.\d]))\d"#, "a literal length: use Theme.Size / Space"),
        (#"\.font\(\.system\(size:"#, "a literal font size: use Theme.Typeface"),
        // Glyphs
        (#"Image\(\s*systemName:"#, "an SF Symbol: use Icon"),
        (#"systemImage:"#, "an SF Symbol: use Icon"),
        (#"\bimport\s+PhosphorSwift\b"#, "Phosphor directly: use Icon"),
        (#"\bPh\.\w"#, "a Phosphor glyph directly: use Icon"),
    ]

    func testAppViewsUseOnlyThemeAndIcon() throws {
        let files = try Self.folders.flatMap { try swiftFiles(under: Self.ios.appendingPathComponent($0)) }
        XCTAssertGreaterThan(files.count, 10, "found the app's sources")
        var problems: [String] = []
        let compiled = try Self.rules.map { (try NSRegularExpression(pattern: $0.pattern), $0.why) }
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for (n, line) in text.components(separatedBy: "\n").enumerated() {
                let code = Self.stripComment(line)
                for (re, why) in compiled where re.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil {
                    problems.append("\(file.path.replacingOccurrences(of: Self.ios.path + "/", with: "")):\(n + 1): \(why)\n    \(line.trimmingCharacters(in: .whitespaces))")
                }
            }
        }
        XCTAssertTrue(problems.isEmpty, "\n" + problems.joined(separator: "\n"))
    }

    /// The lint itself catches what it should (so a broken pattern can't pass silently).
    func testRulesCatchTheExamples() throws {
        let bad = [
            "Color(red: 0.2, green: 0.1, blue: 0)", "let c = 0xFF8800", "Text(\"x\").foregroundStyle(.orange)",
            "Color.accentColor", ".padding(12)", ".padding(.horizontal, 8)", "VStack(spacing: 4)",
            "RoundedRectangle(cornerRadius: 10)", ".frame(width: 34, height: 34)", "Image(systemName: \"xmark\")",
            "Label(\"x\", systemImage: \"plus\")", "Ph.check.regular", "import PhosphorSwift", ".opacity(0.5)",
            "Color(.secondarySystemBackground)", ".font(.system(size: 52))",
        ]
        let good = [
            ".padding(Theme.Space.s3)", "VStack(spacing: Theme.Space.s1)", ".foregroundStyle(Theme.textMuted)",
            "Icon(.approve, size: .lg)", ".lineLimit(1 ... 6)", "// Color.red in a comment", ".frame(maxWidth: .infinity)", "VStack(spacing: 0)", "Spacer(minLength: 0)",
        ]
        let compiled = try Self.rules.map { try NSRegularExpression(pattern: $0.pattern) }
        func hits(_ s: String) -> Bool {
            let code = Self.stripComment(s)
            return compiled.contains { $0.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil }
        }
        for b in bad { XCTAssertTrue(hits(b), "the lint catches: \(b)") }
        for g in good { XCTAssertFalse(hits(g), "the lint allows: \(g)") }
    }

    /// The line without a trailing `//` comment (not inside a string: good enough for our sources).
    static func stripComment(_ line: String) -> String {
        var inString = false
        var prev: Character = " "
        for (i, ch) in zip(line.indices, line) {
            if ch == "\"" && prev != "\\" { inString.toggle() }
            if !inString, ch == "/", prev == "/" {
                return String(line[..<line.index(before: i)])
            }
            prev = ch
        }
        return line
    }

    private func swiftFiles(under dir: URL) throws -> [URL] {
        guard let walker = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil) else { return [] }
        return walker.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
    }
}
