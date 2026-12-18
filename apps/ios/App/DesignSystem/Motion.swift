import AftermathDesign
import SwiftUI

// Calm v2 motion (spec "Motion"): one ease, no bounce, content arrives once top to bottom, and
// Reduce Motion turns all of it off. Tokens are `Theme.Motion`.

extension View {
    /// Rises 8 pt and fades in once, the first time it appears: the `index`-th item of a list or
    /// screen arrives `Theme.Motion.riseStagger` after the one before, capped at five steps (the
    /// header is 0). Still under Reduce Motion.
    func riseIn(_ index: Int = 0) -> some View {
        modifier(RiseIn(index: index))
    }

    /// Marks a lazy list: only the rows it shows when it arrives rise in. A row a lazy stack makes
    /// later (scrolled into view, or made again after it was dropped off screen) shows at once;
    /// rising it in left the rows coming into view blank for over half a second while scrolling.
    func riseInScope() -> some View {
        modifier(RiseInScope())
    }

    /// Like `riseInScope()`, with the moment the list arrived given by the caller (nil: not yet,
    /// every row rises in). Set it in the same update that brings new rows (a lane switch).
    func riseInScope(since start: Date?) -> some View {
        environment(\.riseInDeadline, start.map { $0.addingTimeInterval(RiseIn.window) })
    }

    /// Pops once (0.4 → 1.08 → 1) whenever `value` changes, as the tab bar's count badge does.
    /// Still under Reduce Motion.
    func popOnChange<V: Equatable>(of value: V) -> some View {
        modifier(PopOnChange(value: value))
    }
}

private struct RiseInScope: ViewModifier {
    /// When the list was made (its rows are made in the same update, just after).
    @State private var start = Date()

    func body(content: Content) -> some View {
        content.riseInScope(since: start)
    }
}

private struct RiseInDeadlineKey: EnvironmentKey {
    static let defaultValue: Date? = nil
}

extension EnvironmentValues {
    /// Rows made after this moment show at once instead of rising in (nil: all rise in).
    var riseInDeadline: Date? {
        get { self[RiseInDeadlineKey.self] }
        set { self[RiseInDeadlineKey.self] = newValue }
    }
}

private struct RiseIn: ViewModifier {
    /// How long after its list arrived a row still rises in.
    static let window: TimeInterval = 0.5

    let index: Int
    @State private var shown = false
    /// When this row was made (a lazy stack makes rows as they scroll into view).
    @State private var born = Date()
    @Environment(\.riseInDeadline) private var deadline
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var late: Bool { deadline.map { born > $0 } ?? false }

    func body(content: Content) -> some View {
        let visible = shown || reduceMotion || late
        content
            .opacity(visible ? 1 : 0)
            .offset(y: visible ? 0 : Theme.Motion.riseOffset)
            .onAppear {
                guard !shown, !reduceMotion else { return }
                if late {
                    shown = true
                    return
                }
                // Header 0 s; items .06, .10, .14, .18, then .22 for the rest.
                let step = min(max(index, 0), Theme.Motion.riseSteps)
                let delay = step == 0 ? 0 : Theme.Motion.riseDelay + Double(step - 1) * Theme.Motion.riseStagger
                withAnimation(Theme.Motion.ease(Theme.Motion.rise).delay(delay)) { shown = true }
            }
    }
}

private struct PopOnChange<V: Equatable>: ViewModifier {
    let value: V
    @State private var trigger = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .keyframeAnimator(initialValue: CGFloat(1), trigger: trigger) { view, scale in
                view.scaleEffect(scale)
            } keyframes: { _ in
                KeyframeTrack {
                    CubicKeyframe(Theme.Motion.popFrom, duration: 0)
                    CubicKeyframe(Theme.Motion.popOver, duration: Theme.Motion.pop * 0.7)
                    CubicKeyframe(1, duration: Theme.Motion.pop * 0.3)
                }
            }
            .onChange(of: value) {
                if !reduceMotion { trigger += 1 }
            }
    }
}
