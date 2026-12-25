import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// Words whose parts can be selected: SwiftUI's own `textSelection` on the iPhone only copies the
/// whole text, so this is a text view with nothing of its own but the selection.
struct SelectableText: UIViewRepresentable {
    let text: NSAttributedString

    func makeUIView(context: Context) -> UITextView {
        // TextKit 1: its measure is exact, which a lazy list needs.
        let view = UITextView(usingTextLayoutManager: false)
        view.isEditable = false
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = false
        view.linkTextAttributes = [.foregroundColor: UIColor(Theme.link)]
        view.tintColor = UIColor(Theme.link)
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        guard context.coordinator.text !== text, context.coordinator.text != text else { return }
        context.coordinator.text = text
        context.coordinator.sizes = [:]
        // Words still coming in: what is selected stays selected.
        let selected = view.selectedRange
        view.attributedText = text
        if selected.length > 0, NSMaxRange(selected) <= text.length { view.selectedRange = selected }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = min(proposal.width ?? .greatestFiniteMagnitude, 100_000)
        guard width > 0 else { return nil }
        if let known = context.coordinator.sizes[width] { return known }
        let fit = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let size = CGSize(width: min(ceil(fit.width), width), height: ceil(fit.height))
        context.coordinator.sizes[width] = size
        return size
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        var text: NSAttributedString?
        var sizes: [CGFloat: CGSize] = [:]
    }
}

/// Plain selectable words in the thread's size.
struct SelectableWords: View {
    let text: String
    var role: MessageText.Role = .body
    var mono = false
    var leading: CGFloat = 0
    var color: Color = Theme.text
    @Environment(\.messageSize) private var size

    var body: some View {
        SelectableText(text: MessageWords.plain(text, role: role, mono: mono, leading: leading, color: color, size: size))
    }
}

/// Markdown's headings, paragraphs and lists in a row, as one text: a selection can run across them.
struct SelectableProse: View, Equatable {
    let blocks: [MarkdownBlock]
    let leading: CGFloat
    let gap: CGFloat
    var color: Color = Theme.text
    var cached = true
    @Environment(\.messageSize) private var size

    nonisolated static func == (a: SelectableProse, b: SelectableProse) -> Bool {
        a.blocks == b.blocks && a.leading == b.leading && a.gap == b.gap && a.color == b.color && a.cached == b.cached
    }

    var body: some View {
        SelectableText(text: MessageWords.prose(blocks, leading: leading, gap: gap, color: color, size: size, cached: cached))
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A thread's words with their fonts, for a text view.
@MainActor
enum MessageWords {
    static func font(_ role: MessageText.Role, size: CGFloat, weight: UIFont.Weight = .regular, mono: Bool = false, italic: Bool = false) -> UIFont {
        let base = UIFont.systemFont(ofSize: size * role.share, weight: weight).fontDescriptor
        var descriptor = base.withDesign(mono ? .monospaced : .rounded) ?? base
        if italic { descriptor = descriptor.withSymbolicTraits(descriptor.symbolicTraits.union(.traitItalic)) ?? descriptor }
        return UIFont(descriptor: descriptor, size: 0)
    }

    static func plain(_ text: String, role: MessageText.Role, mono: Bool, leading: CGFloat, color: Color, size: CGFloat) -> NSAttributedString {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = size * leading
        return NSAttributedString(string: text, attributes: [
            .font: font(role, size: size, mono: mono), .foregroundColor: UIColor(color), .paragraphStyle: style,
        ])
    }

    static func prose(_ blocks: [MarkdownBlock], leading: CGFloat, gap: CGFloat, color: Color, size: CGFloat, cached: Bool) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let ink = UIColor(color)
        let spacing = size * leading

        /// `before`: the room over it; the line above already ends with the line spacing.
        func add(_ words: NSAttributedString, before: CGFloat, indent: CGFloat = 0, hang: CGFloat = 0) {
            let style = NSMutableParagraphStyle()
            style.lineSpacing = spacing
            style.paragraphSpacingBefore = out.length == 0 ? 0 : max(before - spacing, 0)
            style.firstLineHeadIndent = indent
            style.headIndent = indent + hang
            if hang > 0 { style.tabStops = [NSTextTab(textAlignment: .left, location: indent + hang)] }
            if out.length > 0 { out.append(NSAttributedString(string: "\n", attributes: [.font: font(.body, size: size)])) }
            let paragraph = NSMutableAttributedString(attributedString: words)
            // A line break inside a paragraph is not a new one.
            paragraph.mutableString.replaceOccurrences(of: "\n", with: "\u{2028}", range: NSRange(location: 0, length: paragraph.length))
            paragraph.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: paragraph.length))
            out.append(paragraph)
        }

        for block in blocks {
            switch block {
            case let .heading(level, text):
                add(inline(text, role: level <= 1 ? .heading : .body, bold: true, ink: ink, size: size, cached: cached), before: gap + Theme.Space.s1)
            case let .paragraph(text):
                add(inline(text, role: .body, bold: false, ink: ink, size: size, cached: cached), before: gap)
            case let .list(ordered, start, items):
                let digits = UIFont.monospacedDigitSystemFont(ofSize: size, weight: .regular)
                let marks = items.enumerated().map { i, item in
                    item.checked.map { $0 ? "☑" : "☐" } ?? (ordered ? "\(start + i)." : "•")
                }
                let hang = ceil(marks.map { ($0 as NSString).size(withAttributes: [.font: digits]).width }.max() ?? 0) + Theme.Space.s1_5
                for (i, item) in items.enumerated() {
                    let line = NSMutableAttributedString(string: marks[i] + "\t", attributes: [.font: digits, .foregroundColor: UIColor(Theme.textMuted)])
                    line.append(inline(item.text, role: .body, bold: false, ink: ink, size: size, cached: cached))
                    add(line, before: i == 0 ? gap : Theme.Space.s2, indent: CGFloat(item.depth) * Theme.Size.indent, hang: hang)
                }
            default:
                break
            }
        }
        return out
    }

    private static func inline(_ text: String, role: MessageText.Role, bold: Bool, ink: UIColor, size: CGFloat, cached: Bool) -> NSAttributedString {
        let parsed = cached ? MarkdownCache.inline(text) : MarkdownCache.inlineUncached(text)
        let out = NSMutableAttributedString()
        for run in parsed.runs {
            let intent = run.inlinePresentationIntent ?? []
            let strong = bold || intent.contains(.stronglyEmphasized)
            var attributes: [NSAttributedString.Key: Any] = [
                .font: font(role, size: size, weight: strong ? .bold : .regular, mono: intent.contains(.code), italic: intent.contains(.emphasized)),
                .foregroundColor: ink,
            ]
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link { attributes[.link] = link }
            out.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attributes))
        }
        return out
    }
}
