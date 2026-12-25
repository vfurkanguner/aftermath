import AftermathDesign
import AftermathKit
import SwiftUI

/// The launch: the mark draws itself (its horizon, its sun, its reflections), "Aftermath" under it,
/// and "Connecting to <Mac>" at the foot while the chosen Mac is actually connecting. Then it
/// cross-fades into the first screen. Its first frame is the static launch screen (`Theme.bg`), so
/// there is no flash. Under Reduce Motion it shows the final frame, still, and only fades.
struct SplashView: View {
    let onFinish: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    /// The word's rise and the foot's fade, then a short hold on the whole before the cross-fade.
    private enum Timing {
        static let mark = 0.9
        static let word = (delay: 0.5, duration: 0.5)
        static let foot = (delay: 0.8, duration: 0.4)
        static let hold = 1.3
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
        VStack(spacing: Theme.Space.s8) {
            AftermathMark(progress: min(max(time / Timing.mark, 0), 1), color: Theme.text)
                .frame(width: Theme.Size.splashMark, height: Theme.Size.splashMark)
            Text("Aftermath")
                .font(Theme.Typeface.hero)
                .foregroundStyle(Theme.text)
                .opacity(Self.phase(time, Timing.word))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .bottom) {
            if let name = connectingTo {
                Text("Connecting to \(name)")
                    .font(Theme.Typeface.md)
                    .foregroundStyle(Theme.textTertiary)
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
