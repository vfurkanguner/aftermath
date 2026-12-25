import AftermathDesign
import AftermathKit
import SwiftUI

/// A thread in the list: its state's shape (nothing when it just waits to be read), its title, and
/// when it last moved. One with threads under it has a chevron that shows them.
struct ThreadRow: View {
    let node: ThreadNode
    /// Under another thread: further in, smaller, its finished work marked too.
    var sub = false
    /// nil: nothing under it.
    var expanded: Bool?
    var highlight = ""
    var toggle: () -> Void = {}
    let open: () -> Void

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            // Its own button beside the row's, so the chevron never opens the thread.
            Button(action: open) {
                HStack(spacing: Theme.Space.s3) {
                    mark.frame(width: Theme.Size.stateColumn)
                    Text(title)
                        .font(sub ? Theme.Typeface.callout.weight(.medium) : Theme.Typeface.rowTitle)
                        .foregroundStyle(sub ? Theme.textSecondary : Theme.text)
                        .lineLimit(1)
                }
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(spoken)
            .accessibilityIdentifier("thread-\(node.id)")
            // The name takes the room it needs before the time's empty part does.
            .layoutPriority(1)
            if let expanded {
                Button(action: toggle) {
                    Icon(.chevronRight, size: .sm)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .foregroundStyle(Theme.iconMuted)
                        .frame(width: Theme.Size.touch, alignment: .leading)
                        .frame(maxHeight: .infinity)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(expanded ? "Hide its threads" : "Show its threads")
                .accessibilityIdentifier("thread-toggle-\(node.id)")
            }
            Button(action: open) {
                HStack(spacing: Theme.Space.s2) {
                    Spacer(minLength: 0)
                    if node.thread.worktree != nil { Icon(.branch, size: .sm).foregroundStyle(Theme.iconMuted) }
                    if quiet {
                        Text(node.updated.map { Self.ago($0) } ?? "")
                            .font(Theme.Typeface.md)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textTertiary)
                            .fixedSize()
                    }
                }
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHidden(true)
        }
        .padding(.leading, Theme.Layout.screenEdge + (sub ? Theme.Size.subRowInset : 0))
        .padding(.trailing, Theme.Layout.screenEdge)
        .frame(minHeight: sub ? Theme.Size.subRow : Theme.Size.listRow)
    }

    private var state: ThreadNode.State { sub ? node.own : node.state }
    private var quiet: Bool { state == .quiet || state == .failed && !sub }

    @ViewBuilder private var mark: some View {
        switch state {
        case .working: StateShape(.working)
        case .needsYou: StateShape(.needsYou)
        case .failed: StateShape(.failed)
        case .quiet:
            if sub { StateShape(.done) } else { Color.clear.frame(height: 0) }
        }
    }

    private var name: String { node.thread.title.isEmpty ? "New thread" : node.thread.title }

    /// What the search matched reads heavier.
    private var title: AttributedString {
        var text = AttributedString(name)
        if !highlight.isEmpty, let hit = text.range(of: highlight, options: .caseInsensitive) { text[hit].inlinePresentationIntent = .stronglyEmphasized }
        return text
    }

    private var spoken: String {
        let words: String? = switch state {
        case .working: "Working"
        case .needsYou: "Needs you"
        case .failed: "Failed"
        case .quiet: node.updated.map { Self.ago($0) }
        }
        return [name, words].compactMap { $0 }.joined(separator: ", ")
    }

    /// "now", "18m", "17h", "2d", then the day.
    static func ago(_ date: Date, now: Date = Date()) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m" }
        if seconds < 86400 { return "\(Int(seconds / 3600))h" }
        if seconds < 7 * 86400 { return "\(Int(seconds / 86400))d" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}
