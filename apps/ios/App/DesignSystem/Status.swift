import AftermathDesign
import SwiftUI

/// A count of things that need you (new replies, waiting threads): an Apple blue capsule with
/// white, tabular, heavy figures, at least as wide as it is tall. It pops once when the
/// count changes. `compact` is the tab bar's smaller, fixed-size badge.
struct CountBadge: View {
    let count: Int
    /// What VoiceOver reads ("2 need you"); the figure alone otherwise.
    var label: String?
    /// The tab bar's 16 pt badge with 10 pt figures (fixed, as the bar's icons).
    var compact = false
    @ScaledMetric(relativeTo: .caption2) private var side = Theme.Size.countBadge

    var body: some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(compact ? Theme.Typeface.tabBadge : Theme.Typeface.xs.weight(.heavy))
            .monospacedDigit()
            .foregroundStyle(Theme.onAction)
            .lineLimit(1)
            .padding(.horizontal, Theme.Space.s1)
            .frame(minWidth: compact ? Theme.Size.tabBadge : side, minHeight: compact ? Theme.Size.tabBadge : side)
            .background(Capsule().fill(Theme.action))
            .popOnChange(of: count)
            .accessibilityElement()
            .accessibilityLabel(label ?? "\(count)")
    }
}

/// A lamp beside text (design system `StatusDot`). Never alone: it always carries a VoiceOver label.
struct StatusDot: View {
    let tone: StatusTone
    let label: String

    var body: some View {
        Circle()
            .fill(Theme.status(tone).fg)
            .frame(width: Theme.Size.dot, height: Theme.Size.dot)
            .accessibilityLabel(label)
    }
}

/// Something loading: the working pinwheel, small.
struct Spinner: View {
    var tone: StatusTone = .neutral

    var body: some View {
        StateShape(.working, size: Theme.Size.pillShape, label: "Loading")
    }
}

/// A measured amount in a range (design system `Meter`): a track and its fill, read as a value.
struct Meter: View {
    let value: Double
    var tone: StatusTone = .running
    let label: String

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.pressed)
                Capsule()
                    .fill(tone == .running ? Theme.state(.working) : Theme.status(tone).fg)
                    .frame(width: geo.size.width * min(max(value, 0), 1))
            }
        }
        .frame(height: Theme.Size.meter)
        .themeAnimation(value: value)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue(Text("\(Int((min(max(value, 0), 1) * 100).rounded())) percent"))
    }
}

/// What went wrong, and a way to dismiss it: the warning tone, inline.
struct InlineNotice: View {
    let text: String
    var tone: StatusTone = .warning
    var dismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.s2) {
            Icon(tone == .danger ? .error : .warning, size: .sm)
            Text(text).font(Theme.Typeface.base).frame(maxWidth: .infinity, alignment: .leading)
            if let dismiss {
                IconButton(.close, label: "Dismiss", size: .sm, action: dismiss)
            }
        }
        .foregroundStyle(Theme.status(tone).fg)
    }
}
