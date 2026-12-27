import SwiftUI

/// How a piece of work is going, as one flat shape in one colour (`WorkState`): the pinwheel turns
/// while work runs, and holds still under Reduce Motion. Decorative unless it gets a `label`: the
/// row's words say the state too, wherever there are words.
public struct StateShape: View {
    let state: WorkState
    let label: String?
    let color: Color?
    @ScaledMetric private var side: CGFloat
    @State private var turned = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ state: WorkState, size: CGFloat = Theme.Size.state, color: Color? = nil, label: String? = nil) {
        self.state = state
        self.label = label
        self.color = color
        _side = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    private var spinAnimation: Animation? {
        guard state == .working, !reduceMotion, turned else { return nil }
        return .timingCurve(0.6, 0, 0.3, 1, duration: Theme.Motion.pinwheel).repeatForever(autoreverses: false)
    }

    public var body: some View {
        StateOutline(state: state)
            .fill(color ?? Theme.state(state))
            .frame(width: side, height: side)
            // Scoped animation closure (iOS 17+): isolates `repeatForever` strictly to the pinwheel
            // rotation so it can never leak into global SwiftUI layout transactions and bounce
            // sibling views (header, composer, suggestion chip, model effort).
            .animation(spinAnimation) { view in
                view.rotationEffect(.degrees(turned ? 180 : 0))
            }
            .onAppear(perform: sync)
            .onChange(of: state) { sync() }
            .onChange(of: reduceMotion) { sync() }
            .accessibilityElement()
            .accessibilityLabel(label ?? "")
            .accessibilityHidden(label == nil)
    }

    private func sync() {
        turned = false
        guard state == .working, !reduceMotion else { return }
        Task { @MainActor in
            guard state == .working, !reduceMotion else { return }
            turned = true
        }
    }
}

/// The five outlines, drawn on the design's 40 × 40 grid.
struct StateOutline: Shape {
    let state: WorkState

    /// The star's points, around from the top.
    private static let star: [(CGFloat, CGFloat)] = [
        (20, 3), (24.6, 9.2), (32, 8), (30.8, 15.4), (37, 20), (30.8, 24.6), (32, 32), (24.6, 30.8),
        (20, 37), (15.4, 30.8), (8, 32), (9.2, 24.6), (3, 20), (9.2, 15.4), (8, 8), (15.4, 9.2),
    ]

    func path(in rect: CGRect) -> Path {
        var p = Path()
        switch state {
        case .working:
            p.move(to: CGPoint(x: 20, y: 20))
            p.addArc(center: CGPoint(x: 20, y: 20), radius: 16, startAngle: .degrees(-90), endAngle: .degrees(0), clockwise: false)
            p.closeSubpath()
            p.move(to: CGPoint(x: 20, y: 20))
            p.addArc(center: CGPoint(x: 20, y: 20), radius: 16, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
            p.closeSubpath()
        case .needsYou:
            p.addLines(Self.star.map { CGPoint(x: $0.0, y: $0.1) })
            p.closeSubpath()
        case .done:
            p.addEllipse(in: CGRect(x: 4, y: 4, width: 32, height: 32))
        case .queued:
            p.addRoundedRect(in: CGRect(x: 6, y: 15, width: 28, height: 10), cornerSize: CGSize(width: 5, height: 5))
        case .failed:
            var triangle = Path()
            triangle.addLines([CGPoint(x: 20, y: 6), CGPoint(x: 35, y: 33), CGPoint(x: 5, y: 33)])
            triangle.closeSubpath()
            p = triangle.union(triangle.strokedPath(StrokeStyle(lineWidth: 3, lineJoin: .round)))
        }
        let scale = min(rect.width, rect.height) / 40
        return p.applying(CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: scale, y: scale))
    }
}
