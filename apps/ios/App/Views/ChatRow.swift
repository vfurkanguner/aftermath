import AftermathDesign
import AftermathKit
import SwiftUI

/// A chat in the Chats list (Calm v2 flat row): the project's tile (its first letter, with a
/// spinner on the corner while a turn runs and the needs-you dot while it waits for you), the
/// title and how long ago it moved, then one short line saying where it is. The row that needs you
/// is bolder, sits on a faint light band and carries a "Review" pill; running work shows the
/// horizon line when there is a real fraction to show (its subagents, done of all).
struct ChatRow: View, Equatable {
    let thread: ThreadSummary
    let projectName: String
    /// Pre-parsed `thread.updatedAt` from `HostModel.chatItems` so rows skip repeated ISO-8601 parsing.
    var updatedAtDate: Date? = nil
    /// The last row draws no rule under it.
    var last = false

    private var needsYou: Bool { thread.status == .awaitingApproval }

    var body: some View {
        HStack(alignment: .center, spacing: Self.gap) {
            tile
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
                    Text(thread.title.isEmpty ? "New chat" : thread.title)
                        .font(needsYou ? Theme.Typeface.callout.weight(.semibold) : Theme.Typeface.rowTitle)
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(updatedAtDate.map { Self.shortDate($0) } ?? Self.short(thread.updatedAt))
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textMuted)
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize()
                }
                HStack(alignment: .center, spacing: Theme.Space.s2) {
                    Text(thread.statusLine)
                        .font(Theme.Typeface.md)
                        .foregroundStyle(needsYou ? Theme.textSecondary : Theme.textMuted)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if needsYou {
                        StatusBadge(text: "Review", tone: .warning)
                            .fixedSize()
                            .accessibilityLabel("Waiting for approval")
                    }
                }
                .padding(.top, Theme.Space.s1)
                if let progress = thread.progress {
                    HorizonProgress(value: progress, label: "Subagents done")
                        .padding(.top, Theme.Space.s1)
                }
            }
        }
        .padding(.horizontal, Theme.Layout.screenEdge)
        .padding(.vertical, Theme.Layout.rowVertical)
        .frame(maxWidth: .infinity, minHeight: Theme.Layout.rowMin, alignment: .leading)
        .background { if needsYou { Color.clear.needsYouBand() } }
        .overlay(alignment: .bottom) {
            if !last { Hairline().padding(.leading, Self.dividerInset) }
        }
        .contentShape(Rectangle())
    }

    /// The project's tile: its first letter on a 44 pt rounded square, the state on its corner.
    private var tile: some View {
        Text(projectName.first.map { String($0).lowercased() } ?? "")
            .font(Theme.Typeface.title)
            .foregroundStyle(Theme.textSecondary)
            .frame(width: Theme.Size.touch, height: Theme.Size.touch)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous).fill(Theme.surface2))
            .overlay(alignment: .bottomTrailing) { corner.offset(x: Theme.Space.s1, y: Theme.Space.s1) }
            .accessibilityHidden(projectName.isEmpty)
            .accessibilityLabel(projectName)
    }

    @ViewBuilder private var corner: some View {
        switch thread.status {
        case .running:
            ProgressView()
                .controlSize(.mini)
                .tint(Theme.text)
                .frame(width: Theme.Size.countBadge, height: Theme.Size.countBadge)
                .background(Circle().fill(Theme.bg))
                .accessibilityLabel("Running")
        case .awaitingApproval:
            NeedsYouDot(on: Theme.bg)
        case .idle, .other:
            EmptyView()
        }
    }

    private static let gap = Theme.Space.s3 + Theme.Space.s0_5
    /// Where the rule under a row starts: under the text, past the tile.
    static let dividerInset = Theme.Layout.screenEdge + Theme.Size.touch + gap

    static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// Without fractional seconds. Made once: a formatter per call (for every row, on every
    /// workspace update and in the list's sort) cost the main thread while scrolling.
    static let isoPlain = ISO8601DateFormatter()

    static func date(_ text: String) -> Date? {
        iso.date(from: text) ?? isoPlain.date(from: text)
    }

    /// "now", "2 min", "3 hr", "Yesterday", then the day.
    static func short(_ text: String, now: Date = Date()) -> String {
        guard let date = date(text) else { return "" }
        return shortDate(date, now: now)
    }

    static func shortDate(_ date: Date, now: Date = Date()) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60)) min" }
        if Calendar.current.isDateInToday(date) { return "\(Int(seconds / 3600)) hr" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}

extension ThreadSummary {
    /// The row's one line, from what the host sends: approval, the running turn (its subagents, or
    /// the card's stage), else the card's column or its attention flag.
    var statusLine: String {
        switch status {
        case .awaitingApproval:
            return card?.attention ?? "Wants your approval"
        case .running:
            if !subagents.isEmpty { return "Subagents \(subagentsDone)/\(subagents.count)" }
            switch card?.column {
            case BoardColumn.test.rawValue: return "Testing"
            case BoardColumn.review.rawValue: return "Reviewing"
            case BoardColumn.merge.rawValue: return "Merging"
            default: return "Working"
            }
        case .idle, .other:
            if let attention = card?.attention { return attention }
            if let column = card?.column { return Self.columnWords(column) }
            if queuePaused != nil { return "Queue paused" }
            return "Done"
        }
    }

    /// Running work's real fraction, when there is one: its subagents, done of all.
    var progress: Double? {
        guard status == .running, !subagents.isEmpty else { return nil }
        return Double(subagentsDone) / Double(subagents.count)
    }

    private var subagentsDone: Int { subagents.filter { !$0.isRunning }.count }

    private static func columnWords(_ column: String) -> String {
        switch BoardColumn(rawValue: column) {
        case .backlog: return "In backlog"
        case .todo: return "To do"
        case .inProgress: return "In progress"
        case .review: return "In review"
        case .test: return "In test"
        case .merge: return "Merging"
        case .done: return "Done"
        case nil: return column.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}
