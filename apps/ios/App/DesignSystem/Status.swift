import AftermathDesign
import SwiftUI

/// A state in words (design system `StatusBadge`): the tone's fill, hairline and text, with an
/// optional icon or a spinner for live work.
struct StatusBadge: View {
    let text: String
    let tone: StatusTone
    var icon: IconName?
    var live = false

    var body: some View {
        HStack(spacing: Theme.Space.s1) {
            if live {
                Spinner(tone: tone)
            } else if let icon {
                Icon(icon, size: .sm, weight: .fill)
            }
            Text(text).lineLimit(1)
        }
        .font(Theme.Typeface.sm.weight(.medium))
        .foregroundStyle(Theme.status(tone).fg)
        .padding(.horizontal, Theme.Space.s2)
        .padding(.vertical, Theme.Space.s0_5)
        .background(Capsule().fill(Theme.status(tone).bg))
        .overlay(Capsule().strokeBorder(Theme.status(tone).border, lineWidth: Theme.hairline))
        .accessibilityElement(children: .combine)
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

/// Live work: the system's activity indicator in a status colour (it already stops for Reduce
/// Motion's sake where the system does).
struct Spinner: View {
    var tone: StatusTone = .neutral

    var body: some View {
        ProgressView()
            .controlSize(.small)
            .tint(Theme.status(tone).fg)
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
                Capsule().fill(Theme.surface2)
                Capsule()
                    .fill(Theme.status(tone).fg)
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

/// Nothing here yet, and the action that fills it: an illustration (UI 9: the desktop's set, for
/// the moments people start, wait or find nothing) or a duotone icon, a title, a line, one action.
struct EmptyState<Action: View>: View {
    var icon: IconName?
    var illustration: Illustration.Name?
    let title: String
    var message: String?
    let action: Action

    init(icon: IconName, title: String, message: String? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
        self.icon = icon
        self.title = title
        self.message = message
        self.action = action()
    }

    init(illustration: Illustration.Name, title: String, message: String? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
        self.illustration = illustration
        self.title = title
        self.message = message
        self.action = action()
    }

    var body: some View {
        VStack(spacing: Theme.Space.s3) {
            if let illustration {
                Illustration(illustration, size: .md)
                    .accessibilityIdentifier("empty-illustration-\(illustration.rawValue)")
            } else if let icon {
                Icon(icon, size: .illustration, weight: .duotone)
                    .foregroundStyle(Theme.textMuted)
            }
            Text(title)
                .font(Theme.Typeface.title)
                .foregroundStyle(Theme.text)
            if let message {
                Text(message)
                    .font(Theme.Typeface.md)
                    .foregroundStyle(Theme.textMuted)
            }
            action.padding(.top, Theme.Space.s2)
        }
        .multilineTextAlignment(.center)
        .padding(Theme.Space.s8)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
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
