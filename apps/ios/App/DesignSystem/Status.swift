import AftermathDesign
import SwiftUI

/// A state in words: the Calm StatePill (Design System §10). A neutral `hover` pill, a 6 pt dot and
/// a 12/500 label in `textSecondary`; the dot says the tone (success, danger; the primary for live
/// work, breathing every 1.4 s unless Reduce Motion; tertiary for routine states). Danger also
/// colours the label ("Tests failed"). "Needs you" — the `warning` tone, no yellow (Calm v2) — is
/// the same neutral pill with a strong hairline edge, primary text and a primary dot that breathes
/// every 2 s, unless `quiet` asks for the plain pill with a primary dot ("Unreachable").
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
            PillDot(color: dot, period: breath)
            Text(text).lineLimit(1)
        }
        .font(Theme.Typeface.sm.weight(.medium))
        .foregroundStyle(label)
        .padding(.horizontal, Theme.Space.s3)
        .frame(minHeight: Theme.Size.pill)
        .background(Capsule().fill(solid ? Theme.warningSolid : Theme.hover))
        .overlay(Capsule().strokeBorder(solid ? Theme.status(.warning).border : Color.clear, lineWidth: Theme.hairline))
        .accessibilityElement(children: .combine)
    }

    private var solid: Bool { tone == .warning && !quiet }

    private var label: Color {
        if solid { return Theme.onWarningSolid }
        if tone == .danger { return Theme.status(.danger).fg }
        return Theme.textSecondary
    }

    private var dot: Color {
        if solid { return Theme.onWarningSolid }
        if live { return Theme.text }
        switch tone {
        case .success, .danger, .warning, .info: return Theme.status(tone).fg
        case .running: return Theme.text
        case .neutral: return Theme.textTertiary
        }
    }

    private var breath: Double? {
        if solid { return Theme.Motion.ring }
        return live ? Theme.Motion.breathe : nil
    }
}

/// The StatePill's 6 pt dot; live work breathes it (opacity to 35% and back every `period`
/// seconds), still under Reduce Motion.
private struct PillDot: View {
    let color: Color
    /// One breath's length, or nil for a still dot.
    var period: Double?
    private var pulsing: Bool { period != nil }
    @State private var dim = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: Theme.Size.pillDot, height: Theme.Size.pillDot)
            .opacity(pulsing && dim ? Theme.breathOpacity : 1)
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
        withAnimation(.easeInOut(duration: (period ?? Theme.Motion.breathe) / 2).repeatForever(autoreverses: true)) { dim = true }
    }
}

/// "Needs you" on a row's tile (Calm v2 `.ct-st.wait`): a primary dot with a slow ring that grows
/// and fades every 2 s, ringed in the canvas so it sits on the tile's corner. Still under Reduce
/// Motion. Decorative: the row's words say it.
struct NeedsYouDot: View {
    /// The surface around the dot (the ring that cuts it out of the tile).
    var on: Color = Theme.bg
    @State private var ringing = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Circle()
            .fill(Theme.text)
            .frame(width: Theme.Size.needsDot, height: Theme.Size.needsDot)
            .background {
                if !reduceMotion {
                    Circle()
                        .fill(Theme.text)
                        .scaleEffect(ringing ? Theme.Size.needsRingScale : 1)
                        .opacity(ringing ? 0 : Theme.ringOpacity)
                }
            }
            .padding(Theme.Size.horizonRing)
            .background(Circle().fill(on))
            .accessibilityHidden(true)
            .onAppear(perform: ring)
            .onChange(of: reduceMotion) { ring() }
    }

    private func ring() {
        var still = Transaction(animation: nil)
        still.disablesAnimations = true
        withTransaction(still) { ringing = false }
        guard !reduceMotion else { return }
        withAnimation(.easeOut(duration: Theme.Motion.ring).repeatForever(autoreverses: false)) { ringing = true }
    }
}

/// A count of things that need you (Calm v2 CountBadge, no yellow): a text-primary capsule with
/// canvas-coloured, tabular, semibold figures, at least as wide as it is tall. It pops once when the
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
            .font(compact ? Theme.Typeface.tabBadge : Theme.Typeface.xs.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(Theme.bg)
            .lineLimit(1)
            .padding(.horizontal, Theme.Space.s1)
            .frame(minWidth: compact ? Theme.Size.tabBadge : side, minHeight: compact ? Theme.Size.tabBadge : side)
            .background(Capsule().fill(Theme.text))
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
