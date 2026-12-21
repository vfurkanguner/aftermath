import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// Markdown as blocks (spec §7.4): inline runs through `AttributedString(markdown:)`, code blocks
/// in SF Mono with Copy, horizontally scrollable, tables as monospaced text.
/// `prose`: the agent's words in a thread (Calm `.prose`), plain on the canvas at 16/24; otherwise
/// the body size (a plan inside its card).
/// `streaming`: splits completed leading blocks from the live trailing block so deltas only
/// re-parse the tail and never pollute `MarkdownCache` with transient streaming prefixes.
struct MarkdownView: View {
    let text: String
    var prose = false
    var streaming = false

    var body: some View {
        VStack(alignment: .leading, spacing: prose ? Theme.Space.s3 : Theme.Space.s2) {
            if streaming {
                let split = Markdown.splitStreaming(text)
                let stableBlocks = split.stable.isEmpty ? [] : MarkdownCache.blocks(split.stable)
                let tailBlocks = split.tail.isEmpty ? [] : Markdown.blocks(split.tail)
                ForEach(Array(stableBlocks.enumerated()), id: \.offset) { _, block in
                    BlockView(block: block, cached: true).equatable()
                }
                ForEach(Array(tailBlocks.enumerated()), id: \.offset) { offset, block in
                    BlockView(block: block, cached: false)
                        .equatable()
                        .id("tail-\(stableBlocks.count + offset)")
                }
            } else {
                ForEach(Array(MarkdownCache.blocks(text).enumerated()), id: \.offset) { _, block in
                    BlockView(block: block, cached: true).equatable()
                }
            }
        }
        .font(prose ? Theme.Typeface.callout : Theme.Typeface.body)
        .lineSpacing(prose ? Theme.Size.proseLineSpacing : 0)
        .foregroundStyle(Theme.text)
        .tint(Theme.link)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }
}

struct BlockView: View, Equatable {
    let block: MarkdownBlock
    var cached = true

    static func == (lhs: BlockView, rhs: BlockView) -> Bool {
        lhs.block == rhs.block && lhs.cached == rhs.cached
    }

    var body: some View {
        switch block {
        case let .heading(level, text):
            Text(inline(text)).font(level <= 1 ? Theme.Typeface.display : level == 2 ? Theme.Typeface.title : Theme.Typeface.md.weight(.semibold))
                .padding(.top, Theme.Space.s1)
        case let .paragraph(text):
            Text(inline(text))
        case let .list(ordered, start, items):
            VStack(alignment: .leading, spacing: Theme.Space.s1) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                    HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s1_5) {
                        Text(marker(ordered: ordered, number: start + i, item: item))
                            .monospacedDigit()
                            .foregroundStyle(Theme.textMuted)
                        Text(inline(item.text))
                    }
                    .padding(.leading, CGFloat(item.depth) * Theme.Size.indent)
                }
            }
        case let .code(language, text):
            CodeBlock(text: text, language: language)
        case let .quote(blocks):
            HStack(spacing: Theme.Space.s2) {
                Rectangle().fill(Theme.border).frame(width: Theme.Size.quoteBar)
                VStack(alignment: .leading, spacing: Theme.Space.s1_5) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in BlockView(block: b, cached: cached).equatable() }
                }
                .foregroundStyle(Theme.textMuted)
            }
        case let .table(text):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text).font(Theme.Typeface.monoSmall)
            }
        case .rule:
            Hairline()
        }
    }

    func marker(ordered: Bool, number: Int, item: ListItem) -> String {
        if let checked = item.checked { return checked ? "☑" : "☐" }
        return ordered ? "\(number)." : "•"
    }

    func inline(_ text: String) -> AttributedString {
        cached ? MarkdownCache.inline(text) : MarkdownCache.inlineUncached(text)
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

/// Code (a fenced block, a tool's output): SF Mono on `surface`, a header with its language and
/// Copy, scrolling sideways rather than wrapping.
struct CodeBlock: View {
    let text: String
    let language: String?
    var tone: StatusTone?
    @Environment(\.showToast) private var showToast

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Theme.Space.s2) {
                Icon(.code, size: .sm)
                Text(language.flatMap { $0.isEmpty ? nil : $0 } ?? "Output")
                    .font(Theme.Typeface.sm)
                Spacer(minLength: 0)
                Button {
                    UIPasteboard.general.string = text
                    showToast("Copied")
                } label: {
                    ButtonLabel("Copy", icon: .copy).font(Theme.Typeface.sm.weight(.medium))
                }
                .buttonStyle(.text)
                .frame(minHeight: Theme.Size.touch)
                .accessibilityLabel("Copy code")
                .accessibilityIdentifier("code-copy")
            }
            .foregroundStyle(Theme.textMuted)
            .padding(.leading, Theme.Space.s3)
            .padding(.trailing, Theme.Space.s2)
            Hairline()
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text)
                    .font(Theme.Typeface.mono)
                    .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.text)
                    .textSelection(.enabled)
                    .padding(Theme.Space.s3)
            }
        }
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.border, lineWidth: Theme.hairline))
    }
}
