import SwiftUI

/// Calm v2's empty-state illustrations (spec card 3b): monochrome drawings in the palette's greys
/// with one bright element, ported from `design/ios/source/ill.py` (a 240 × 180 viewBox, the same
/// geometry). Small loops only, and none under Reduce Motion: the dragged card floats 4 pt, the z's
/// rise, the caret blinks. Decorative unless given a `label`: the title beside it says the message.
///
/// `EmptyState` (App) puts it in a soft pool of light; use it directly only for a custom layout.
public struct CalmIllustration: View {
    public enum Name: String, CaseIterable, Sendable {
        /// No chats: the agent's reply bubble, your bright bubble, a caret waiting.
        case chats
        /// No cards: three lanes, one bright card lifted mid-drag under the pointer.
        case board
        /// No Mac: a laptop showing a pairing code, a phone beside it.
        case macs
        /// The Mac is asleep: a dark laptop, a bright crescent moon, rising z's.
        case asleep
        /// No results: a bright magnifier over empty lines.
        case search
    }

    /// The drawing's size in points (its viewBox, 240 × 180).
    public static let size = CGSize(width: CalmIlloGeometry.width, height: CalmIlloGeometry.height)

    let name: Name
    let label: String?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ name: Name, label: String? = nil) {
        self.name = name
        self.label = label
    }

    public var body: some View {
        let palette: Palette = scheme == .light ? .daylight : .carbon
        let marks = Self.marks(name)
        let animated = !reduceMotion && marks.contains { $0.motion != .none }
        TimelineView(.animation(minimumInterval: nil, paused: !animated)) { timeline in
            let t = animated ? timeline.date.timeIntervalSinceReferenceDate : nil
            Canvas { ctx, canvas in
                let s = min(canvas.width / CalmIlloGeometry.width, canvas.height / CalmIlloGeometry.height)
                let dx = (canvas.width - CalmIlloGeometry.width * s) / 2
                let dy = (canvas.height - CalmIlloGeometry.height * s) / 2
                for mark in marks {
                    let pose = mark.motion.pose(at: t)
                    guard pose.opacity > 0 else { continue }
                    var layer = ctx
                    layer.opacity = mark.alpha * pose.opacity
                    let place = CGAffineTransform(translationX: dx, y: dy + pose.dy * s).scaledBy(x: s, y: s)
                    switch mark.kind {
                    case let .shape(path):
                        let placed = path.applying(place)
                        if let fill = mark.fill { layer.fill(placed, with: .color(fill.color(palette))) }
                        if let stroke = mark.stroke {
                            let style = StrokeStyle(lineWidth: mark.width * s, lineCap: mark.cap, lineJoin: .round, dash: mark.dash.map { $0 * s })
                            layer.stroke(placed, with: .color(stroke.color(palette)), style: style)
                        }
                    case let .glyph(text, size, baseline):
                        let point = baseline.applying(place)
                        let ink = (mark.fill ?? .detail).color(palette)
                        let resolved = layer.resolve(Text(text).font(.system(size: size * s, weight: .semibold)).foregroundColor(ink))
                        layer.draw(resolved, at: point, anchor: .init(x: 0, y: 0.8))
                    }
                }
            }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .accessibilityHidden(label == nil)
        .accessibilityLabel(label.map { Text($0) } ?? Text(""))
        .accessibilityAddTraits(label == nil ? [] : .isImage)
    }

    /// Every colour a drawing uses (for the tests).
    static func colors(_ name: Name, palette: Palette) -> [RGB] {
        marks(name).flatMap { [$0.fill, $0.stroke].compactMap { $0?.rgb(palette) } }
    }
}

// MARK: - The drawings (ill.py)

enum CalmIlloGeometry {
    static let width: CGFloat = 240
    static let height: CGFloat = 180
}

/// A colour by role (`ill.py`): ground, body, raised face, details, the one bright thing, the
/// outline, and marks drawn on the bright thing.
enum CalmInk {
    case ground, body, face, detail, hi, line, onHi

    func rgb(_ p: Palette) -> RGB {
        switch self {
        case .ground: p.chrome.ill0
        case .body: p.chrome.ill1
        case .face: p.chrome.ill2
        case .detail: p.chrome.ill3
        case .hi: p.chrome.illHi
        case .line: p.chrome.illLine
        case .onHi: p.chrome.illOnHi
        }
    }

    func color(_ p: Palette) -> Color {
        let c = rgb(p)
        return Color(.sRGB, red: c.r, green: c.g, blue: c.b, opacity: c.a)
    }
}

/// A mark's small loop (`ill-lift`, `ill-z`, `ill-caret`).
enum CalmIlloMotion: Equatable {
    case none
    /// Floats up 4 pt and back, ease-in-out, every 3.2 s.
    case float
    /// Shows half of every second (`steps(1)`).
    case blink
    /// Rises 12 pt while it fades in then out, every 2.4 s, starting `delay` seconds late.
    case drift(delay: Double)

    /// Where the mark is at `t` (seconds), or at rest when `t` is nil (Reduce Motion, or still).
    func pose(at t: Double?) -> (dy: CGFloat, opacity: Double) {
        guard let t else { return (0, 1) }
        switch self {
        case .none:
            return (0, 1)
        case .float:
            let p = t.truncatingRemainder(dividingBy: Theme.Motion.float) / Theme.Motion.float
            return (-4 * (1 - cos(2 * .pi * p)) / 2, 1)
        case .blink:
            let p = t.truncatingRemainder(dividingBy: Theme.Motion.blink) / Theme.Motion.blink
            return (0, p < 0.5 ? 1 : 0)
        case let .drift(delay):
            let shifted = t - delay
            let raw = shifted.truncatingRemainder(dividingBy: Theme.Motion.drift) / Theme.Motion.drift
            let p = raw < 0 ? raw + 1 : raw
            let eased = 1 - pow(1 - p, 2)
            let opacity = p < 0.4 ? p / 0.4 : 1 - (p - 0.4) / 0.6
            return (4 - 12 * eased, opacity)
        }
    }
}

struct CalmMark {
    enum Kind {
        case shape(Path)
        /// Text drawn with its baseline's left end at the point (SVG `<text x y>`).
        case glyph(String, size: CGFloat, baseline: CGPoint)
    }

    let kind: Kind
    var fill: CalmInk?
    var stroke: CalmInk?
    var width: CGFloat = 1
    var dash: [CGFloat] = []
    var cap: CGLineCap = .butt
    var alpha: Double = 1
    var motion: CalmIlloMotion = .none

    /// Its box in the viewBox (a glyph's approximate box).
    var bounds: CGRect {
        switch kind {
        case let .shape(path):
            return path.boundingRect.insetBy(dx: -(stroke == nil ? 0 : width / 2), dy: -(stroke == nil ? 0 : width / 2))
        case let .glyph(_, size, baseline):
            return CGRect(x: baseline.x, y: baseline.y - size * 0.8, width: size * 0.6, height: size)
        }
    }
}

private func box(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat, fill: CalmInk? = nil, stroke: CalmInk? = nil, width: CGFloat = 1, dash: [CGFloat] = [], alpha: Double = 1, rotate: (CGFloat, CGFloat, CGFloat)? = nil, motion: CalmIlloMotion = .none) -> CalmMark {
    var path = Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: r, style: .circular)
    if let r = rotate {
        let t = CGAffineTransform(translationX: r.1, y: r.2).rotated(by: r.0 * .pi / 180).translatedBy(x: -r.1, y: -r.2)
        path = path.applying(t)
    }
    return CalmMark(kind: .shape(path), fill: fill, stroke: stroke, width: width, dash: dash, alpha: alpha, motion: motion)
}

private func svg(_ data: String, fill: CalmInk? = nil, stroke: CalmInk? = nil, width: CGFloat = 1, cap: CGLineCap = .butt, motion: CalmIlloMotion = .none) -> CalmMark {
    CalmMark(kind: .shape(SVGPath.parse(data)), fill: fill, stroke: stroke, width: width, cap: cap, motion: motion)
}

private func dot(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat, fill: CalmInk? = nil, stroke: CalmInk? = nil, width: CGFloat = 1) -> CalmMark {
    CalmMark(kind: .shape(Path(ellipseIn: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2))), fill: fill, stroke: stroke, width: width)
}

/// The ground shadow every drawing stands on.
private func ground(rx: CGFloat = 88) -> CalmMark {
    CalmMark(kind: .shape(Path(ellipseIn: CGRect(x: 120 - rx, y: 164 - 9, width: rx * 2, height: 18))), fill: .ground)
}

extension CalmIllustration {
    static func marks(_ name: Name) -> [CalmMark] {
        switch name {
        case .chats:
            return [
                ground(),
                box(34, 36, 128, 78, 22, fill: .face, stroke: .line),
                svg("M58 114 L50 132 L76 114 Z", fill: .face),
                box(54, 56, 74, 8, 4, fill: .detail),
                box(54, 72, 90, 8, 4, fill: .detail),
                box(54, 88, 52, 8, 4, fill: .detail),
                box(112, 98, 96, 48, 18, fill: .hi),
                svg("M186 146 L196 160 L176 146 Z", fill: .hi),
                box(128, 114, 48, 6, 3, fill: .onHi, alpha: 0.75),
                box(128, 126, 30, 6, 3, fill: .onHi, alpha: 0.4),
                box(182, 110, 3, 22, 1.5, fill: .onHi, motion: .blink),
            ]
        case .board:
            let lanes: [CalmMark] = [CGFloat(30), 92, 154].map { x in box(x, 34, 58, 118, 14, fill: .body, stroke: .line) }
            let spots: [(CGFloat, CGFloat)] = [(36, 44), (36, 72), (98, 44), (160, 44), (160, 72), (160, 100)]
            let cards: [CalmMark] = spots.map { spot in box(spot.0, spot.1, 46, 22, 7, fill: .face) }
            let tilt: (CGFloat, CGFloat, CGFloat) = (-6, 136, 101)
            return [ground(rx: 96)] + lanes + cards + [
                box(98, 72, 46, 22, 7, stroke: .detail, dash: [3, 3]),
                box(104, 86, 64, 30, 9, fill: .hi, rotate: tilt, motion: .float),
                box(114, 95, 34, 5, 2.5, fill: .onHi, alpha: 0.7, rotate: tilt, motion: .float),
                box(114, 105, 20, 5, 2.5, fill: .onHi, alpha: 0.35, rotate: tilt, motion: .float),
                svg("M160 112 l0 22 l6 -6 l5 11 l5 -2 l-5 -11 l8 0 Z", fill: .hi, stroke: .onHi, width: 1.5, motion: .float),
            ]
        case .macs:
            var code: [CalmMark] = []
            for i in 0 ..< 16 {
                let x = CGFloat(66 + (i % 4) * 11)
                let y = CGFloat(62 + (i / 4) * 11)
                let ink: CalmInk = (i * 7) % 3 != 0 ? .hi : .detail
                code.append(box(x, y, 8, 8, 2, fill: ink))
            }
            let laptop: [CalmMark] = [
                ground(rx: 98),
                box(28, 44, 116, 78, 10, fill: .face, stroke: .line),
                box(36, 52, 100, 62, 5, fill: .ground),
                svg("M16 126 h140 a4 4 0 0 1 -4 8 h-132 a4 4 0 0 1 -4 -8 Z", fill: .body),
            ]
            let link: [CalmMark] = [dot(152, 94, 2.5, fill: .detail), dot(162, 94, 2.5, fill: .detail), dot(172, 94, 2.5, fill: .detail)]
            let phone: [CalmMark] = [
                box(180, 58, 44, 88, 11, fill: .face, stroke: .line),
                box(186, 66, 32, 70, 6, fill: .ground),
                box(194, 92, 16, 16, 4, stroke: .hi, width: 2),
                box(196, 60, 12, 3, 1.5, fill: .ground),
            ]
            return laptop + code + link + phone
        case .asleep:
            return [
                ground(rx: 90),
                box(50, 52, 140, 86, 10, fill: .face, stroke: .line),
                box(58, 60, 124, 70, 5, fill: .ground),
                svg("M36 142 h168 a4 4 0 0 1 -4 8 h-160 a4 4 0 0 1 -4 -8 Z", fill: .body),
                svg("M132 82 a16 16 0 1 0 14 24 a13 13 0 1 1 -14 -24 Z", fill: .hi),
                CalmMark(kind: .glyph("z", size: 16, baseline: CGPoint(x: 152, y: 44)), fill: .detail, motion: .drift(delay: 0)),
                CalmMark(kind: .glyph("z", size: 12, baseline: CGPoint(x: 166, y: 30)), fill: .detail, motion: .drift(delay: 0.6)),
            ]
        case .search:
            let rows: [(CGFloat, CGFloat)] = [(58, 80), (76, 60), (94, 88), (112, 48)]
            let lines: [CalmMark] = rows.map { row in box(60, row.0, row.1, 8, 4, fill: .face) }
            return [ground(rx: 80), box(44, 40, 124, 96, 16, fill: .body, stroke: .line)] + lines + [
                dot(160, 104, 26, fill: .ground, stroke: .hi, width: 7),
                svg("M179 123 l22 22", stroke: .hi, width: 9, cap: .round),
            ]
        }
    }
}
