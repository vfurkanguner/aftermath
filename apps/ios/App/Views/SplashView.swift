import AftermathDesign
import AftermathKit
import SwiftUI

/// The launch (Calm v2, `iOS-Splash.png`): the mark's sun rises once from behind its horizon, the
/// horizon and its lower lines draw outward with three hairlines carrying it to the screen's edges,
/// a soft neutral light grows behind the sun; then "Aftermath" and its line fade up, and "Connecting
/// to <Mac>" sits at the foot while the chosen Mac is actually connecting. Then the splash
/// cross-fades into the first screen. Its first frame is the static launch screen (`Theme.bg`), so
/// there is no flash. Under Reduce Motion it shows the final frame, still, and only fades.
struct SplashView: View {
    let onFinish: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    /// The words' rise (0.6 s from 0.9 s and 1.05 s) and the foot's fade (0.6 s from 1.4 s), then a
    /// short hold on the whole before the cross-fade.
    private enum Timing {
        static let word = (delay: 0.9, duration: 0.6)
        static let tagline = (delay: 1.05, duration: 0.6)
        static let foot = (delay: 1.4, duration: 0.6)
        static let hold = 1.9
    }

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            if reduceMotion {
                frame(at: .infinity)
            } else {
                TimelineView(.animation) { context in
                    frame(at: context.date.timeIntervalSince(start))
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .task {
            start = Date()
            let hold = reduceMotion ? Theme.Motion.slow : Timing.hold
            try? await Task.sleep(for: .seconds(hold))
            if Self.held { return }
            onFinish()
        }
    }

    private func frame(at time: Double) -> some View {
        VStack(spacing: 0) {
            Spacer(minLength: 0)
            SplashMark(time: time)
            Text("Aftermath")
                .font(Theme.Typeface.splashWord)
                .tracking(Theme.Tracking.splashWord)
                .foregroundStyle(Theme.text)
                .padding(.top, Theme.Space.s16)
                .modifier(Rise(progress: Self.phase(time, Timing.word)))
            Text("Your Mac's agents, in your pocket")
                .font(Theme.Typeface.body)
                .foregroundStyle(Theme.textMuted)
                .padding(.top, Theme.Space.s2)
                .modifier(Rise(progress: Self.phase(time, Timing.tagline)))
            Spacer(minLength: 0)
        }
        .multilineTextAlignment(.center)
        .overlay(alignment: .bottom) {
            if let name = connectingTo {
                HStack(spacing: Theme.Space.s2) {
                    Spinner()
                    Text("Connecting to \(name)")
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textMuted)
                }
                .padding(.bottom, Theme.Space.s10)
                .opacity(Self.phase(time, Timing.foot))
            }
        }
    }

    /// The Mac the app is connecting to right now, if any (the chosen one, else the first).
    private var connectingTo: String? {
        guard let host = model.chosenHost ?? model.hosts.first, host.state == .connecting else { return nil }
        return host.name
    }

    private static func phase(_ time: Double, _ timing: (delay: Double, duration: Double)) -> Double {
        let x = min(max((time - timing.delay) / timing.duration, 0), 1)
        return 1 - pow(1 - x, 3)
    }

    /// Debug only: the design snapshots hold the splash (`-AftermathTestHoldSplash YES`).
    private static var held: Bool {
        #if DEBUG
        UserDefaults.standard.bool(forKey: AppModel.testHoldSplashKey)
        #else
        false
        #endif
    }

    /// The cross-fade into the first screen.
    static var fade: Animation { Theme.Motion.ease(Theme.Motion.slow) }
}

/// Text rising into place (Calm `ios-rise`): from 8 pt below, transparent.
private struct Rise: ViewModifier {
    let progress: Double

    func body(content: Content) -> some View {
        content
            .opacity(progress)
            .offset(y: Theme.Motion.riseOffset * (1 - progress))
    }
}

/// The app icon as a tile (Calm `.mark`): the white mark at 72 % on the icon's near-black gradient,
/// radius 22 % with continuous corners and a 12 % white inner edge. The same in both schemes: it is
/// the icon. The sign-in step (96 pt) and a notification preview (38 pt).
struct MarkTile: View {
    let side: CGFloat
    var progress: Double = 1

    static let step: CGFloat = 96
    static let notification: CGFloat = 38
    /// The mark's share of the tile, and the tile's corner radius as a share of its side.
    private static let markShare: CGFloat = 0.72
    private static let radiusShare: CGFloat = 0.22

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: side * Self.radiusShare, style: .continuous)
        AftermathMark(progress: progress, color: Theme.Chrome.markInk)
            .frame(width: side * Self.markShare, height: side * Self.markShare)
            .frame(width: side, height: side)
            .background(LinearGradient(colors: [Theme.Chrome.markTileTop, Theme.Chrome.markTileBottom], startPoint: .top, endPoint: .bottom), in: shape)
            .overlay(shape.strokeBorder(Theme.Chrome.markTileEdge, lineWidth: Theme.hairline))
            .accessibilityHidden(true)
    }
}
