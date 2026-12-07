import AftermathKit
import SwiftUI

/// Markdown as blocks (spec §7.4): inline runs through `AttributedString(markdown:)`, code blocks
/// monospaced and horizontally scrollable, tables as monospaced text.
struct MarkdownView: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(Markdown.blocks(text).enumerated()), id: \.offset) { _, block in
                BlockView(block: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }
}

struct BlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case let .heading(level, text):
            Text(inline(text)).font(level <= 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
        case let .paragraph(text):
            Text(inline(text))
        case let .list(ordered, start, items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(marker(ordered: ordered, number: start + i, item: item))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                        Text(inline(item.text))
                    }
                    .padding(.leading, CGFloat(item.depth) * 16)
                }
            }
        case let .code(_, text):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text).font(.system(.footnote, design: .monospaced)).padding(10)
            }
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        case let .quote(blocks):
            HStack(spacing: 8) {
                Rectangle().fill(.tertiary).frame(width: 3)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in BlockView(block: b) }
                }
                .foregroundStyle(.secondary)
            }
        case let .table(text):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text).font(.system(.caption, design: .monospaced))
            }
        case .rule:
            Divider()
        }
    }

    func marker(ordered: Bool, number: Int, item: ListItem) -> String {
        if let checked = item.checked { return checked ? "☑" : "☐" }
        return ordered ? "\(number)." : "•"
    }

    func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}
