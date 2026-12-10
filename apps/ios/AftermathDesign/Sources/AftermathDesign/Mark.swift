import SwiftUI

/// The Aftermath mark (`apps/desktop/build/icon.svg`): a sun clearing the horizon, its reflection
/// fading below. Drawn at any `progress` from 0 (nothing: the launch screen's empty canvas) to 1
/// (the whole mark), so the splash can animate it:
///
/// 1. the horizon draws out from the middle (0 → 0.35);
/// 2. the sun's ring sweeps up from the horizon (0.2 → 0.65);
/// 3. the sun's core rises from behind the horizon (0.35 → 0.8);
/// 4. the reflections fade in, near then far (0.55 → 0.85, 0.65 → 0.95).
public struct AftermathMark: View {
    let progress: Double
    let color: Color

    public init(progress: Double = 1, color: Color = Theme.text) {
        self.progress = progress
        self.color = color
    }

    // The SVG's geometry (a 1024 canvas), and the square the mark's ink fits in.
    enum G {
        static let box = CGRect(x: 236, y: 275, width: 552, height: 552)
        static let center = CGPoint(x: 512, y: 560)
        static let ring: CGFloat = 160
        static let core: CGFloat = 72
        static let horizon: ClosedRange<CGFloat> = 276 ... 748
        static let reflections: [(y: CGFloat, x: ClosedRange<CGFloat>, width: CGFloat, alpha: Double)] = [
            (640, 372 ... 652, 28, 0.6),
            (708, 444 ... 580, 24, 0.3),
        ]
        static let stroke: CGFloat = 36
    }

    /// 0…1 of a phase that runs from `a` to `b` of the whole, eased out.
    static func phase(_ p: Double, _ a: Double, _ b: Double) -> Double {
        let t = min(max((p - a) / (b - a), 0), 1)
        return 1 - pow(1 - t, 3)
    }

    public var body: some View {
        Canvas { ctx, size in
            let s = min(size.width, size.height) / G.box.width
            let dx = (size.width - G.box.width * s) / 2 - G.box.minX * s
            let dy = (size.height - G.box.height * s) / 2 - G.box.minY * s
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s + dx, y: y * s + dy) }
            let line = StrokeStyle(lineWidth: G.stroke * s, lineCap: .round)
            let c = pt(G.center.x, G.center.y)

            // 1. The horizon, from the middle out.
            let h = Self.phase(progress, 0, 0.35)
            if h > 0 {
                let half = (G.horizon.upperBound - G.horizon.lowerBound) / 2 * h
                var path = Path()
                path.move(to: pt(G.center.x - half, G.center.y))
                path.addLine(to: pt(G.center.x + half, G.center.y))
                ctx.stroke(path, with: .color(color), style: line)
            }

            // 3. The core rises from behind the horizon (clipped to above it).
            let k = Self.phase(progress, 0.35, 0.8)
            if k > 0 {
                var above = ctx
                above.clip(to: Path(CGRect(x: 0, y: 0, width: size.width, height: c.y)))
                let lift = (1 - k) * G.core * s
                var core = Path()
                core.addArc(center: CGPoint(x: c.x, y: c.y + lift), radius: G.core * s, startAngle: .degrees(180), endAngle: .degrees(360), clockwise: false)
                core.closeSubpath()
                above.fill(core, with: .color(color))
            }

            // 2. The ring sweeps up from both ends of its arc.
            let r = Self.phase(progress, 0.2, 0.65)
            if r > 0 {
                var ring = Path()
                ring.addArc(center: c, radius: G.ring * s, startAngle: .degrees(180), endAngle: .degrees(180 + 90 * r), clockwise: false)
                ring.move(to: CGPoint(x: c.x + G.ring * s, y: c.y))
                ring.addArc(center: c, radius: G.ring * s, startAngle: .degrees(360), endAngle: .degrees(360 - 90 * r), clockwise: true)
                ctx.stroke(ring, with: .color(color), style: line)
            }

            // 4. The reflections fade in.
            for (i, refl) in G.reflections.enumerated() {
                let f = Self.phase(progress, 0.55 + 0.1 * Double(i), 0.85 + 0.1 * Double(i))
                guard f > 0 else { continue }
                var path = Path()
                path.move(to: pt(refl.x.lowerBound, refl.y))
                path.addLine(to: pt(refl.x.upperBound, refl.y))
                ctx.stroke(path, with: .color(color.opacity(refl.alpha * f)), style: StrokeStyle(lineWidth: refl.width * s, lineCap: .round))
            }
        }
        .accessibilityHidden(true)
    }
}
