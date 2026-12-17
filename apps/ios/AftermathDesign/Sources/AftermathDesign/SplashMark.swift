import SwiftUI

/// The splash's art (Calm v2, `iOS-Splash.html`): the mark at 168 × 115 with its horizon carried to
/// the view's edges by three hairlines, and a soft neutral light behind the sun. Drawn at `time`
/// seconds into the splash, so the splash can play it once:
///
/// - the horizon and its two lower lines draw outward from the middle (0.9 s, 0.1 s apart);
/// - the hairlines draw outward to the edges (1.2 s, 0.12 s apart);
/// - the sun (its ring and core) rises from behind the horizon (1.3 s from 0.25 s);
/// - the light behind it grows in (1.6 s from 0.5 s).
///
/// `time: .infinity` is the final frame (Reduce Motion). Lay it out full width: its height is the
/// mark's; the light spills outside it.
public struct SplashMark: View {
    let time: Double
    let color: Color
    let light: Color

    public init(time: Double = .infinity, color: Color = Theme.text, light: Color = Theme.Chrome.pool) {
        self.time = time
        self.color = color
        self.light = light
    }

    /// When the art is done.
    public static let duration: Double = 1.6

    // The SVG's geometry (viewBox 256 380 512 350).
    enum G {
        static let box = CGRect(x: 256, y: 380, width: 512, height: 350)
        static let center = CGPoint(x: 512, y: 560)
        static let ring: CGFloat = 160
        static let core: CGFloat = 72
        static let rise: CGFloat = 190
        /// The horizon and its two lower lines: y, x span, stroke width, alpha.
        static let lines: [(y: CGFloat, x: ClosedRange<CGFloat>, width: CGFloat, alpha: Double)] = [
            (560, 276 ... 748, 40, 1),
            (640, 372 ... 652, 32, 0.6),
            (708, 444 ... 580, 26, 0.3),
        ]
        static let ringStroke: CGFloat = 40
        /// The hairlines: share of the width and opacity, under each line.
        static let hairlines: [(share: CGFloat, alpha: Double)] = [(1, 1), (0.72, 0.6), (0.44, 0.35)]
        static let hairlineAlpha = 0.14
        /// The light's centre sits this far above the horizon (design points).
        static let lightLift: CGFloat = 18
    }

    /// 0…1 of a phase that starts at `delay` and lasts `duration`, eased out.
    static func phase(_ t: Double, _ delay: Double, _ duration: Double) -> Double {
        let x = min(max((t - delay) / duration, 0), 1)
        return 1 - pow(1 - x, 3)
    }

    public var body: some View {
        let glow = Self.phase(time, 0.5, 1.6)
        Canvas { ctx, size in
            let s = Theme.Size.splashMark.width / G.box.width
            let dx = size.width / 2 - G.center.x * s
            let dy = (size.height - G.box.height * s) / 2 - G.box.minY * s
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s + dx, y: y * s + dy) }

            // The hairlines, from the middle out to the edges, under the mark.
            for (i, hair) in G.hairlines.enumerated() {
                let p = Self.phase(time, 0.12 * Double(i), 1.2)
                guard p > 0 else { continue }
                let y = pt(0, G.lines[i].y).y
                let half = size.width * hair.share / 2 * p
                let mid = size.width / 2
                var path = Path()
                path.move(to: CGPoint(x: mid - half, y: y))
                path.addLine(to: CGPoint(x: mid + half, y: y))
                let ink = color.opacity(G.hairlineAlpha * hair.alpha * p)
                let shading = GraphicsContext.Shading.linearGradient(
                    Gradient(stops: [
                        .init(color: ink.opacity(0), location: 0), .init(color: ink, location: 0.3),
                        .init(color: ink, location: 0.7), .init(color: ink.opacity(0), location: 1),
                    ]),
                    startPoint: CGPoint(x: mid - half, y: y), endPoint: CGPoint(x: mid + half, y: y)
                )
                ctx.stroke(path, with: shading, lineWidth: Theme.hairline)
            }

            // The sun: its ring and core rise together from behind the horizon.
            let r = Self.phase(time, 0.25, 1.3)
            if r > 0 {
                var sky = ctx
                let horizon = pt(0, G.center.y).y
                sky.clip(to: Path(CGRect(x: 0, y: 0, width: size.width, height: horizon)))
                let lift = (1 - r) * G.rise * s
                let c = CGPoint(x: pt(G.center.x, 0).x, y: horizon + lift)
                var ring = Path()
                ring.addArc(center: c, radius: G.ring * s, startAngle: .degrees(180), endAngle: .degrees(360), clockwise: false)
                sky.stroke(ring, with: .color(color), style: StrokeStyle(lineWidth: G.ringStroke * s, lineCap: .round))
                var core = Path()
                core.addArc(center: c, radius: G.core * s, startAngle: .degrees(180), endAngle: .degrees(360), clockwise: false)
                core.closeSubpath()
                sky.fill(core, with: .color(color))
            }

            // The horizon and its two lower lines, from the middle out.
            for (i, line) in G.lines.enumerated() {
                let p = Self.phase(time, 0.1 * Double(i), 0.9)
                guard p > 0 else { continue }
                let half = (line.x.upperBound - line.x.lowerBound) / 2 * p
                var path = Path()
                path.move(to: pt(G.center.x - half, line.y))
                path.addLine(to: pt(G.center.x + half, line.y))
                ctx.stroke(path, with: .color(color.opacity(line.alpha * p)), style: StrokeStyle(lineWidth: line.width * s, lineCap: .round))
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: Theme.Size.splashMark.height)
        .background {
            Circle()
                .fill(RadialGradient(
                    stops: [.init(color: light, location: 0), .init(color: light.opacity(0.3), location: 0.55), .init(color: light.opacity(0), location: 1)],
                    center: .center, startRadius: 0, endRadius: Theme.Size.splashGlow / 2
                ))
                .frame(width: Theme.Size.splashGlow, height: Theme.Size.splashGlow)
                .scaleEffect(0.7 + 0.3 * glow)
                .opacity(glow)
                .offset(y: horizonOffset - G.lightLift)
                .allowsHitTesting(false)
        }
        .accessibilityHidden(true)
    }

    /// The horizon's distance from the view's middle (the light centres on the sun).
    private var horizonOffset: CGFloat {
        let s = Theme.Size.splashMark.width / G.box.width
        return (G.center.y - G.box.midY) * s
    }
}
