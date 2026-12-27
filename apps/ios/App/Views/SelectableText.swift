import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// Words whose parts can be selected: SwiftUI's own `textSelection` on the iPhone only copies the
/// whole text, so this is a text view with nothing of its own but the selection.
struct SelectableText: UIViewRepresentable {
    let text: NSAttributedString
    var measureKey: String? = nil

    func makeUIView(context: Context) -> UITextView {
        // TextKit 1: its measure is exact, which a virtualized list needs.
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
        view.accessibilityLabel = text.string
        if selected.length > 0, NSMaxRange(selected) <= text.length { view.selectedRange = selected }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let cap: CGFloat = 100_000
        let availableWidth = min(proposal.width ?? .greatestFiniteMagnitude, cap)
        guard availableWidth > 0 else { return nil }
        if let measureKey, let cached = TextMeasureCache.cached(key: measureKey, width: availableWidth) {
            return cached
        }
        if let known = context.coordinator.sizes[availableWidth] { return known }
        let unboundedHeight = CGFloat.greatestFiniteMagnitude
        let fit = uiView.sizeThatFits(CGSize(width: availableWidth, height: unboundedHeight))
        let fittedWidth = min(ceil(fit.width), availableWidth)
        let fittedHeight = ceil(fit.height)
        let size = CGSize(width: fittedWidth, height: fittedHeight)
        context.coordinator.sizes[availableWidth] = size
        if let measureKey { TextMeasureCache.store(size, key: measureKey, width: availableWidth) }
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
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let dark = scheme == .dark
        let key = MessageWords.plainCacheKey(text, role: role, mono: mono, leading: leading, color: color, size: size, dark: dark)
        SelectableText(
            text: MessageWords.plain(text, role: role, mono: mono, leading: leading, color: color, size: size, dark: dark),
            measureKey: key
        )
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
    @Environment(\.colorScheme) private var scheme

    nonisolated static func == (a: SelectableProse, b: SelectableProse) -> Bool {
        a.blocks == b.blocks && a.leading == b.leading && a.gap == b.gap && a.color == b.color && a.cached == b.cached
    }

    var body: some View {
        let dark = scheme == .dark
        let key = cached ? MessageWords.proseCacheKey(blocks, leading: leading, gap: gap, color: color, size: size, dark: dark) : nil
        SelectableText(
            text: MessageWords.prose(blocks, leading: leading, gap: gap, color: color, size: size, cached: cached, dark: dark),
            measureKey: key
        )
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Shared TextKit 1 sizing cache so virtualized cells recycle with exact heights in O(1).
@MainActor
enum TextMeasureCache {
    private static let cache: NSCache<NSString, NSValue> = {
        let c = NSCache<NSString, NSValue>()
        c.countLimit = 4000
        return c
    }()

    /// Single offscreen TextKit 1 measurer matching `ProseCollectionCell` & `SelectableText` pixel-for-pixel.
    private static let measurer: UITextView = {
        let v = UITextView(usingTextLayoutManager: false)
        v.isEditable = false
        v.isScrollEnabled = false
        v.backgroundColor = .clear
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.adjustsFontForContentSizeCategory = false
        return v
    }()

    static func cached(key: String, width: CGFloat) -> CGSize? {
        let bucket = Int((width * 2).rounded())
        return cache.object(forKey: "\(key)|w:\(bucket)" as NSString)?.cgSizeValue
    }

    static func store(_ size: CGSize, key: String, width: CGFloat) {
        let bucket = Int((width * 2).rounded())
        cache.setObject(NSValue(cgSize: size), forKey: "\(key)|w:\(bucket)" as NSString)
    }

    static func measure(_ attributed: NSAttributedString, width: CGFloat, key: String?) -> CGSize {
        let clampedWidth = max(width, Theme.Size.touch)
        if let key, let hit = cached(key: key, width: clampedWidth) { return hit }
        measurer.attributedText = attributed
        let unboundedHeight = CGFloat.greatestFiniteMagnitude
        let fit = measurer.sizeThatFits(CGSize(width: clampedWidth, height: unboundedHeight))
        let fittedWidth = min(ceil(fit.width), clampedWidth)
        let fittedHeight = ceil(fit.height)
        let size = CGSize(width: fittedWidth, height: fittedHeight)
        if let key { store(size, key: key, width: clampedWidth) }
        return size
    }
}

/// A thread's words with their fonts, cached for fast virtualized scrolling.
@MainActor
enum MessageWords {
    private struct FontKey: Hashable {
        let share: Int
        let size: Int
        let weight: Int
        let mono: Bool
        let italic: Bool
    }

    private static var fonts: [FontKey: UIFont] = [:]

    private static let attributedCache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 2000
        return c
    }()

    static func font(_ role: MessageText.Role, size: CGFloat, weight: UIFont.Weight = .regular, mono: Bool = false, italic: Bool = false) -> UIFont {
        let key = FontKey(
            share: Int((role.share * 100).rounded()),
            size: Int((size * 10).rounded()),
            weight: Int((weight.rawValue * 1000).rounded()),
            mono: mono,
            italic: italic
        )
        if let hit = fonts[key] { return hit }
        let base = UIFont.systemFont(ofSize: size * role.share, weight: weight).fontDescriptor
        var descriptor = base.withDesign(mono ? .monospaced : .rounded) ?? base
        if italic { descriptor = descriptor.withSymbolicTraits(descriptor.symbolicTraits.union(.traitItalic)) ?? descriptor }
        let built = UIFont(descriptor: descriptor, size: 0)
        fonts[key] = built
        return built
    }

    static func plainCacheKey(_ text: String, role: MessageText.Role, mono: Bool, leading: CGFloat, color: Color, size: CGFloat, dark: Bool) -> String {
        "pl:\(dark ? 1 : 0):\(Int((size * 10).rounded())):\(Int((role.share * 100).rounded())):\(mono ? 1 : 0):\(Int((leading * 100).rounded())):\(color.description.hashValue):\(text.hashValue):\(text.utf8.count)"
    }

    static func plain(_ text: String, role: MessageText.Role, mono: Bool, leading: CGFloat, color: Color, size: CGFloat, dark: Bool = true) -> NSAttributedString {
        let key = plainCacheKey(text, role: role, mono: mono, leading: leading, color: color, size: size, dark: dark) as NSString
        if let hit = attributedCache.object(forKey: key), hit.string == text { return hit }
        let style = NSMutableParagraphStyle()
        style.lineSpacing = size * leading
        let built = NSAttributedString(string: text, attributes: [
            .font: font(role, size: size, mono: mono), .foregroundColor: UIColor(color), .paragraphStyle: style,
        ])
        attributedCache.setObject(built, forKey: key)
        return built
    }

    static func proseCacheKey(_ blocks: [MarkdownBlock], leading: CGFloat, gap: CGFloat, color: Color, size: CGFloat, dark: Bool) -> String {
        var h = Hasher()
        h.combine(dark)
        h.combine(Int((size * 10).rounded()))
        h.combine(Int((leading * 100).rounded()))
        h.combine(Int((gap * 10).rounded()))
        h.combine(color.description)
        h.combine(blocks.count)
        for block in blocks { hashBlock(block, into: &h) }
        return "pr:\(h.finalize()):\(blocks.count)"
    }

    private static func hashBlock(_ block: MarkdownBlock, into h: inout Hasher) {
        switch block {
        case let .heading(level, text):
            h.combine(1); h.combine(level); h.combine(text)
        case let .paragraph(text):
            h.combine(2); h.combine(text)
        case let .list(ordered, start, items):
            h.combine(3); h.combine(ordered); h.combine(start); h.combine(items.count)
            for item in items { h.combine(item.depth); h.combine(item.checked); h.combine(item.text) }
        case let .code(lang, text):
            h.combine(4); h.combine(lang); h.combine(text)
        case let .quote(inner):
            h.combine(5); h.combine(inner.count)
            for b in inner { hashBlock(b, into: &h) }
        case let .table(text):
            h.combine(6); h.combine(text)
        case .rule:
            h.combine(7)
        }
    }

    static func prose(_ blocks: [MarkdownBlock], leading: CGFloat, gap: CGFloat, color: Color, size: CGFloat, cached: Bool, dark: Bool = true) -> NSAttributedString {
        let cacheKey: NSString? = cached ? (proseCacheKey(blocks, leading: leading, gap: gap, color: color, size: size, dark: dark) as NSString) : nil
        if let cacheKey, let hit = attributedCache.object(forKey: cacheKey) { return hit }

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
        let result = out.copy() as? NSAttributedString ?? out
        if let cacheKey { attributedCache.setObject(result, forKey: cacheKey) }
        return result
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
