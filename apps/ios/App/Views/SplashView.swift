import AftermathDesign
import SwiftUI

/// The launch animation (≤ 1.2 s): the Aftermath mark draws itself in its app-icon tile on `bg`
/// (the horizon, the sun rising, its reflection), then the splash cross-fades into the first screen.
/// Its first frame is the static launch screen (`UILaunchScreen` → the LaunchBackground colour,
/// `Theme.bg`): the tile fades in as the mark starts, so there is no flash. Under Reduce Motion the
/// whole tile shows still and only fades.
struct SplashView: View {
    let onFinish: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    /// The mark draws in this share of the splash; the rest is the cross-fade.
    private static let drawShare = 0.75
    /// The tile fades in over this share of the draw.
    private static let tileShare = 0.3

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            if reduceMotion {
                MarkTile(side: MarkTile.splash)
            } else {
                TimelineView(.animation) { context in
                    let elapsed = context.date.timeIntervalSince(start)
                    let draw = Theme.Motion.splash * Self.drawShare
                    MarkTile(side: MarkTile.splash, progress: min(elapsed / draw, 1))
                        .opacity(min(elapsed / (draw * Self.tileShare), 1))
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .task {
            start = Date()
            let hold = reduceMotion ? Theme.Motion.slow : Theme.Motion.splash * Self.drawShare
            try? await Task.sleep(for: .seconds(hold))
            if Self.held { return }
            onFinish()
        }
    }

    /// Debug only: the design snapshots hold the splash (`-AftermathTestHoldSplash YES`).
    private static var held: Bool {
        #if DEBUG
        UserDefaults.standard.bool(forKey: AppModel.testHoldSplashKey)
        #else
        false
        #endif
    }

    /// The cross-fade into the first screen, after the draw (`splash × (1 − drawShare)`).
    static var fade: Animation { Theme.Motion.ease(Theme.Motion.splash * (1 - drawShare)) }
}

/// The app icon as a tile (Calm `.mark`): the white mark at 72 % on the icon's near-black gradient,
/// radius 22 % with continuous corners and a 12 % white inner edge. The same in both schemes: it is
/// the icon. The splash (112 pt), the sign-in step (96 pt) and a notification preview (38 pt).
struct MarkTile: View {
    let side: CGFloat
    var progress: Double = 1

    static let splash: CGFloat = 112
    static let step: CGFloat = 96
    static let notification: CGFloat = 38

    /// The icon's own colours (`apps/desktop/build/icon.svg`), not the theme's.
    private static let top = Color(red: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255)
    private static let bottom = Color(red: 0x05 / 255, green: 0x05 / 255, blue: 0x05 / 255)

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: side * 0.22, style: .continuous)
        AftermathMark(progress: progress, color: .white)
            .frame(width: side * 0.72, height: side * 0.72)
            .frame(width: side, height: side)
            .background(LinearGradient(colors: [Self.top, Self.bottom], startPoint: .top, endPoint: .bottom), in: shape)
            .overlay(shape.strokeBorder(Color.white.opacity(0.12), lineWidth: Theme.hairline))
            .accessibilityHidden(true)
    }
}
