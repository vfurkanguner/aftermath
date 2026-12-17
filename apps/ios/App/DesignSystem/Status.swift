import AftermathDesign
import SwiftUI

/// A state in words: the Calm StatePill (Design System §10). A neutral `hover` pill, a 6 pt dot and
/// a 12/500 label in `textSecondary`; the dot says the tone (success, danger, warning; the primary
/// for live work, pulsing unless Reduce Motion; tertiary for routine states). "Needs you" — the
/// `warning` tone — is the one solid pill: the warning fill with dark text and a dark dot, unless
/// `quiet` asks for the neutral pill with a warning dot ("Unreachable").
///
/// Calm pills carry no icon: `icon` is accepted for the call sites and drawn as the dot.
struct StatusBadge: View {
    let text: String
    let tone: StatusTone
    var icon: IconName?
    var live = false
    var quiet = false

    var body: some View {
        HStack(spacing: Theme.Space.s1_5) {
            PillDot(color: dot, pulsing: live)
            Text(text).lineLimit(1)
        }
        .font(Theme.Typeface.sm.weight(.medium))
        .foregroundStyle(solid ? Theme.onWarningSolid : Theme.textSecondary)
        .padding(.horizontal, Theme.Space.s3)
        .frame(minHeight: Theme.Size.pill)
        .background(Capsule().fill(solid ? Theme.warningSolid : Theme.hover))
        .accessibilityElement(children: .combine)
    }

    private var solid: Bool { tone == .warning && !quiet }

    private var dot: Color {
        if solid { return Theme.onWarningSolid }
        if live { return Theme.text }
        switch tone {
        case .success, .danger, .warning, .info: return Theme.status(tone).fg
        case .running: return Theme.text
        case .neutral: return Theme.textTertiary
        }
    }
}

/// The StatePill's 6 pt dot; live work pulses it (Calm: "a pulsing dot for in progress"), still
/// under Reduce Motion.
private struct PillDot: View {
    let color: Color
    var pulsing = false
    @State private var dim = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: Theme.Size.pillDot, height: Theme.Size.pillDot)
            .opacity(pulsing && dim ? Theme.dimmedOpacity : 1)
            // A badge already on screen can turn live later (a host drops and reconnects), so
            // the pulse follows `pulsing`, not only the first appearance.
            .onAppear(perform: syncPulse)
            .onChange(of: pulsing) { syncPulse() }
            .onChange(of: reduceMotion) { syncPulse() }
    }

    private func syncPulse() {
        // Stopping replaces the repeating animation with none, so the dot settles at full opacity.
        var still = Transaction(animation: nil)
        still.disablesAnimations = true
        withTransaction(still) { dim = false }
        guard pulsing, !reduceMotion else { return }
        withAnimation(Theme.Motion.ease(Theme.Motion.slow * 3).repeatForever(autoreverses: true)) { dim = true }
    }
}

/// A count of things that need you (Calm CountBadge): the warning solid pill with dark, tabular,
/// semibold figures, at least as wide as it is tall. The tab bar puts it on Chats.
struct CountBadge: View {
    let count: Int
    /// What VoiceOver reads ("2 need you"); the figure alone otherwise.
    var label: String?
    @ScaledMetric(relativeTo: .caption2) private var side = Theme.Size.countBadge

    var body: some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(Theme.Typeface.xs.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(Theme.onWarningSolid)
            .lineLimit(1)
            .padding(.horizontal, Theme.Space.s1)
            .frame(minWidth: side, minHeight: side)
            .background(Capsule().fill(Theme.warningSolid))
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

/// Live work: the system's activity indicator in a status colour (running: `textSecondary`) (it already stops for Reduce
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
                Capsule().fill(Theme.active)
                Capsule()
                    .fill(tone == .running ? Theme.text : Theme.status(tone).fg)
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
                    .foregroundStyle(Theme.textSecondary)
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
