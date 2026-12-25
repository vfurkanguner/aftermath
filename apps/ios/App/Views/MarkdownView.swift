import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// Markdown as blocks (spec §7.4): inline runs through `AttributedString(markdown:)`, code blocks
/// in SF Mono with Copy, horizontally scrollable, tables as monospaced text.
/// Its size is the reader's (`MessageText`). `prose`: the agent's words in a thread, with roomier
/// lines than text inside a card.
/// `streaming`: splits completed leading blocks from the live trailing block so deltas only
/// re-parse the tail and never pollute `MarkdownCache` with transient streaming prefixes.
struct MarkdownView: View {
    let text: String
    var prose = false
    var streaming = false

    private var leading: CGFloat { prose ? MessageText.proseLeading : MessageText.bubbleLeading }

    var body: some View {
        VStack(alignment: .leading, spacing: prose ? Theme.Space.s3 : Theme.Space.s2) {
            if streaming {
                let split = Markdown.splitStreaming(text)
                let stable = split.stable.isEmpty ? [] : MarkdownRun.runs(MarkdownCache.blocks(split.stable), most: 4)
                let tail = split.tail.isEmpty ? [] : MarkdownRun.runs(Markdown.blocks(split.tail))
                ForEach(Array(stable.enumerated()), id: \.offset) { _, run in RunView(run: run, prose: prose) }
                ForEach(Array(tail.enumerated()), id: \.offset) { offset, run in
                    RunView(run: run, prose: prose, cached: false).id("tail-\(stable.count + offset)")
                }
            } else {
                ForEach(Array(MarkdownRun.runs(MarkdownCache.blocks(text)).enumerated()), id: \.offset) { _, run in
                    RunView(run: run, prose: prose)
                }
            }
        }
        .messageFont(leading: leading)
        .foregroundStyle(Theme.text)
        .tint(Theme.link)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Blocks that read on as one text (headings, paragraphs, lists), or one that stands alone.
enum MarkdownRun: Equatable {
    case words([MarkdownBlock])
    case alone(MarkdownBlock)

    /// `most` blocks in one text: while an answer comes in, each new paragraph lays out only the last few.
    static func runs(_ blocks: [MarkdownBlock], most: Int = .max) -> [MarkdownRun] {
        var out: [MarkdownRun] = []
        for block in blocks {
            switch block {
            case .heading, .paragraph, .list:
                if case let .words(before)? = out.last, before.count < most {
                    out[out.count - 1] = .words(before + [block])
                } else {
                    out.append(.words([block]))
                }
            default: out.append(.alone(block))
            }
        }
        return out
    }
}

private func startsWithHeading(_ blocks: [MarkdownBlock]) -> Bool {
    if case .heading? = blocks.first { true } else { false }
}

private struct RunView: View {
    let run: MarkdownRun
    let prose: Bool
    var color: Color = Theme.text
    var cached = true

    var body: some View {
        switch run {
        case let .words(blocks):
            SelectableProse(
                blocks: blocks, leading: prose ? MessageText.proseLeading : MessageText.bubbleLeading,
                gap: prose ? Theme.Space.s3 : Theme.Space.s2, color: color, cached: cached
            )
            .equatable()
            .padding(.top, startsWithHeading(blocks) ? Theme.Space.s1 : 0)
        case let .alone(.code(language, text)):
            CodeBlock(text: text, language: language)
        case let .alone(.quote(blocks)):
            HStack(spacing: Theme.Space.s2) {
                Rectangle().fill(Theme.border).frame(width: Theme.Size.quoteBar)
                VStack(alignment: .leading, spacing: Theme.Space.s1_5) {
                    ForEach(Array(MarkdownRun.runs(blocks).enumerated()), id: \.offset) { _, run in
                        RunView(run: run, prose: prose, color: Theme.textMuted, cached: cached)
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        case let .alone(.table(text)):
            ScrollView(.horizontal, showsIndicators: false) {
                SelectableWords(text: text, role: .meta, mono: true, color: color)
            }
        case .alone:
            Hairline()
        }
    }
}

/// Parsed markdown, kept by its text: a lazy transcript makes a turn's rows again each time they
/// scroll back into view, and parsing every block and inline run then cost frames mid-scroll.
@MainActor
enum MarkdownCache {
    private final class Blocks {
        let value: [MarkdownBlock]
        init(_ value: [MarkdownBlock]) { self.value = value }
    }

    private final class Inline {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    private static let blockCache: NSCache<NSString, Blocks> = {
        let c = NSCache<NSString, Blocks>()
        c.countLimit = 500
        return c
    }()

    private static let inlineCache: NSCache<NSString, Inline> = {
        let c = NSCache<NSString, Inline>()
        c.countLimit = 4000
        return c
    }()

    static func blocks(_ text: String) -> [MarkdownBlock] {
        let key = text as NSString
        if let hit = blockCache.object(forKey: key) { return hit.value }
        let value = Markdown.blocks(text)
        blockCache.setObject(Blocks(value), forKey: key)
        return value
    }

    static func inline(_ text: String) -> AttributedString {
        let key = text as NSString
        if let hit = inlineCache.object(forKey: key) { return hit.value }
        let value = inlineUncached(text)
        inlineCache.setObject(Inline(value), forKey: key)
        return value
    }

    static func inlineUncached(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}

/// Code (a fenced block): mono on the card grey, scrolling sideways rather than wrapping, with Copy
/// in its corner.
struct CodeBlock: View {
    let text: String
    let language: String?
    @Environment(\.showToast) private var showToast

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Theme.Space.s2) {
                Text(language.flatMap { $0.isEmpty ? nil : $0 } ?? "Code")
                    .messageFont(.meta)
                    .foregroundStyle(Theme.textTertiary)
                Spacer(minLength: 0)
                IconButton(.copy, label: "Copy code", size: .sm) {
                    UIPasteboard.general.string = text
                    showToast("Copied")
                }
                .accessibilityIdentifier("code-copy")
            }
            .padding(.leading, Theme.Space.s4)
            ScrollView(.horizontal, showsIndicators: false) {
                SelectableWords(text: text, role: .meta, mono: true)
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.bottom, Theme.Space.s4)
            }
        }
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
    }
}
