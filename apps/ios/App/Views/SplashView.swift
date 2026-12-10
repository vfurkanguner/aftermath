import AftermathDesign
import SwiftUI

/// The launch animation (≤ 1.2 s): the Aftermath mark draws itself on `bg` (the horizon, the sun
/// rising, its reflection), then the splash cross-fades into the first screen. Its first frame is
/// the static launch screen (`UILaunchScreen` → the LaunchBackground colour, `Theme.bg`), so there
/// is no flash. Under Reduce Motion the whole mark shows still and only fades.
struct SplashView: View {
    let onFinish: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    /// The mark draws in this share of the splash; the rest is the cross-fade.
    private static let drawShare = 0.75

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            if reduceMotion {
                AftermathMark(progress: 1)
                    .frame(width: Theme.Size.mark, height: Theme.Size.mark)
            } else {
                TimelineView(.animation) { context in
                    let elapsed = context.date.timeIntervalSince(start)
                    AftermathMark(progress: min(elapsed / (Theme.Motion.splash * Self.drawShare), 1))
                        .frame(width: Theme.Size.mark, height: Theme.Size.mark)
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .task {
            start = Date()
            let hold = reduceMotion ? Theme.Motion.slow : Theme.Motion.splash * Self.drawShare
            try? await Task.sleep(for: .seconds(hold))
            onFinish()
        }
    }

    /// The cross-fade into the first screen, after the draw (`splash × (1 − drawShare)`).
    static var fade: Animation { Theme.Motion.ease(Theme.Motion.splash * (1 - drawShare)) }
}
