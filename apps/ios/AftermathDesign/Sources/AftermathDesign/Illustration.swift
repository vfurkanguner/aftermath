import SwiftUI

/// Aftermath's own illustrations on the iPhone (UI 9): the desktop's set
/// (`apps/web/src/components/ui/illustration.tsx`) drawn from the same geometry — the same
/// 160 × 120 canvas, the same path data — in the same theme colours: a soft disc of the hue's
/// tint, objects on the paper (`surface`) outlined in the line (`textMuted`), the hue's ink for
/// what matters. Decorative unless given a `label`: the words beside it always say the message.
public struct Illustration: View {
    public enum Name: String, CaseIterable, Sendable {
        case welcome, signIn, phonePairing, machines, emptyChats, noResults, error, allDone
    }

    /// The desktop's sizes (4:3): 96 × 72, 128 × 96, 160 × 120 pt.
    public enum Size: CGFloat, Sendable {
        case sm = 96, md = 128, lg = 160
        public var frame: CGSize { CGSize(width: rawValue, height: rawValue * 3 / 4) }
    }

    let name: Name
    let size: Size
    let hue: Hue?
    let label: String?
    @Environment(\.colorScheme) private var scheme

    public init(_ name: Name, size: Size = .md, hue: Hue? = nil, label: String? = nil) {
        self.name = name
        self.size = size
        self.hue = hue
        self.label = label
    }

    public var body: some View {
        let palette: Palette = scheme == .light ? .daylight : .graphite
        let drawing = Self.drawing(name)
        let ink = palette.hue(hue ?? drawing.hue)
        let shapes = drawing.shapes
        Canvas { ctx, canvas in
            let s = min(canvas.width / IlloGeometry.width, canvas.height / IlloGeometry.height)
            let dx = (canvas.width - IlloGeometry.width * s) / 2
            let dy = (canvas.height - IlloGeometry.height * s) / 2
            let place = CGAffineTransform(translationX: dx, y: dy).scaledBy(x: s, y: s)
            for shape in shapes {
                let path = shape.path.applying(place)
                if let fill = shape.fill { ctx.fill(path, with: .color(fill.color(palette, ink))) }
                if let stroke = shape.stroke {
                    let style = StrokeStyle(lineWidth: shape.width * s, lineCap: .round, lineJoin: .round, dash: shape.dash.map { $0 * s })
                    ctx.stroke(path, with: .color(stroke.color(palette, ink)), style: style)
                }
            }
        }
        .frame(width: size.frame.width, height: size.frame.height)
        .accessibilityHidden(label == nil)
        .accessibilityLabel(label.map { Text($0) } ?? Text(""))
        .accessibilityAddTraits(label == nil ? [] : .isImage)
    }

    /// The hue each drawing is drawn in by default (as on the desktop).
    public static func defaultHue(_ name: Name) -> Hue { drawing(name).hue }

    /// Every colour a drawing uses, by role.
    static func colors(_ name: Name, palette: Palette, hue: Hue? = nil) -> [RGB] {
        let drawing = drawing(name)
        let ink = palette.hue(hue ?? drawing.hue)
        return drawing.shapes.flatMap { [$0.fill, $0.stroke].compactMap { $0?.rgb(palette, ink) } }
    }
}

// MARK: - The drawings (same geometry as illustration.tsx)

enum IlloGeometry {
    static let width: CGFloat = 160
    static let height: CGFloat = 120
    static let stroke: CGFloat = 2.5
}

/// A colour by role: the hue's ink and tint, the line, the paper, the shade, or another hue's ink.
enum IlloInk {
    case fg, bg, line, paper, shade
    case other(Hue)

    func rgb(_ p: Palette, _ ink: HueColors) -> RGB {
        switch self {
        case .fg: ink.fg
        case .bg: ink.bg
        case .line: p.illoLine
        case .paper: p.illoPaper
        case .shade: p.illoShade
        case let .other(hue): p.hue(hue).fg
        }
    }

    func color(_ p: Palette, _ ink: HueColors) -> Color {
        let c = rgb(p, ink)
        return Color(.sRGB, red: c.r, green: c.g, blue: c.b, opacity: c.a)
    }
}

struct IlloShape {
    let path: Path
    var fill: IlloInk?
    var stroke: IlloInk?
    var width: CGFloat = IlloGeometry.stroke
    var dash: [CGFloat] = []
}

struct IlloDrawing {
    let hue: Hue
    let shapes: [IlloShape]
}

private func d(_ data: String, fill: IlloInk? = nil, stroke: IlloInk? = nil, width: CGFloat = IlloGeometry.stroke, dash: [CGFloat] = []) -> IlloShape {
    IlloShape(path: SVGPath.parse(data), fill: fill, stroke: stroke, width: width, dash: dash)
}

private func circle(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat, fill: IlloInk? = nil, stroke: IlloInk? = nil, width: CGFloat = IlloGeometry.stroke) -> IlloShape {
    IlloShape(path: Path(ellipseIn: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2)), fill: fill, stroke: stroke, width: width)
}

private func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, rx: CGFloat, fill: IlloInk? = nil, stroke: IlloInk? = nil, width: CGFloat = IlloGeometry.stroke, dash: [CGFloat] = []) -> IlloShape {
    IlloShape(path: Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: rx), fill: fill, stroke: stroke, width: width, dash: dash)
}

private func line(_ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat, _ ink: IlloInk, width: CGFloat = IlloGeometry.stroke, dash: [CGFloat] = []) -> IlloShape {
    var p = Path()
    p.move(to: CGPoint(x: x1, y: y1))
    p.addLine(to: CGPoint(x: x2, y: y2))
    return IlloShape(path: p, stroke: ink, width: width, dash: dash)
}

private func sparkle(_ x: CGFloat, _ y: CGFloat, r: CGFloat = 5, _ ink: IlloInk) -> IlloShape {
    d("M\(x) \(y - r) Q\(x) \(y) \(x + r) \(y) Q\(x) \(y) \(x) \(y + r) Q\(x) \(y) \(x - r) \(y) Q\(x) \(y) \(x) \(y - r)Z", fill: ink)
}

private func cloud(_ x: CGFloat, _ y: CGFloat) -> String {
    "M\(x + 10) \(y) a12 12 0 0 1 -1 -24 a17 17 0 0 1 31 -9 a20 20 0 0 1 35 11 a11 11 0 0 1 1 22 Z"
}

private let backdrop = circle(80, 62, 50, fill: .bg)

extension Illustration {
    static func drawing(_ name: Name) -> IlloDrawing {
        switch name {
        case .welcome:
            IlloDrawing(hue: .amber, shapes: [
                backdrop,
                d("M54 72 A26 26 0 0 1 106 72 Z", fill: .paper, stroke: .fg),
                d("M66 72 A14 14 0 0 1 94 72 Z", fill: .fg),
                line(80, 32, 80, 24, .fg), line(56, 42, 51, 37, .fg), line(104, 42, 109, 37, .fg),
                line(46, 60, 39, 58, .fg), line(114, 60, 121, 58, .fg),
                line(32, 72, 128, 72, .line),
                line(62, 82, 98, 82, .fg),
                line(72, 91, 88, 91, .fg),
                sparkle(36, 34, .fg),
                sparkle(126, 28, r: 4, .line),
            ])
        case .signIn:
            IlloDrawing(hue: .blue, shapes: [
                backdrop,
                rect(36, 32, 84, 58, rx: 8, fill: .paper, stroke: .line),
                circle(60, 58, 13, fill: .bg, stroke: .fg),
                circle(60, 54, 4.5, fill: .fg),
                d("M51.5 66 a8.5 7 0 0 1 17 0", fill: .fg),
                line(82, 52, 108, 52, .line),
                line(82, 62, 100, 62, .line),
                circle(118, 88, 13, fill: .fg),
                rect(112, 86, 12, 9, rx: 2, fill: .paper),
                d("M114.5 86 v-3 a3.5 3.5 0 0 1 7 0 v3", stroke: .paper, width: 2),
            ])
        case .phonePairing:
            IlloDrawing(hue: .teal, shapes: [
                backdrop,
                rect(58, 18, 44, 84, rx: 9, fill: .paper, stroke: .line),
                line(74, 26, 86, 26, .line),
                rect(66, 38, 11, 11, rx: 2, fill: .fg),
                rect(83, 38, 11, 11, rx: 2, fill: .fg),
                rect(66, 55, 11, 11, rx: 2, fill: .fg),
                rect(84, 56, 4, 4, rx: 1, fill: .line),
                rect(90, 62, 4, 4, rx: 1, fill: .line),
                rect(84, 68, 4, 4, rx: 1, fill: .fg),
                line(72, 88, 88, 88, .shade),
                d("M112 50 a14 14 0 0 1 0 20", stroke: .fg),
                d("M120 43 a24 24 0 0 1 0 34", stroke: .fg),
                d("M48 50 a14 14 0 0 0 0 20", stroke: .line),
            ])
        case .machines:
            IlloDrawing(hue: .violet, shapes: [
                backdrop,
                d(cloud(47, 58), fill: .bg, stroke: .fg),
                line(66, 60, 66, 76, .line, dash: [3, 4]),
                line(96, 60, 96, 76, .line, dash: [3, 4]),
                rect(48, 78, 36, 22, rx: 4, fill: .paper, stroke: .line),
                rect(78, 78, 36, 22, rx: 4, fill: .paper, stroke: .line),
                circle(56, 89, 2.5, fill: .fg),
                circle(86, 89, 2.5, fill: .fg),
                line(64, 89, 76, 89, .shade),
                line(94, 89, 106, 89, .shade),
            ])
        case .emptyChats:
            IlloDrawing(hue: .pink, shapes: [
                backdrop,
                d("M44 30 h48 a10 10 0 0 1 10 10 v18 a10 10 0 0 1 -10 10 h-36 l-10 9 v-9 h-2 a10 10 0 0 1 -10 -10 v-18 a10 10 0 0 1 10 -10 Z", fill: .paper, stroke: .line),
                line(46, 44, 88, 44, .line),
                line(46, 54, 74, 54, .line),
                d("M78 62 h40 a10 10 0 0 1 10 10 v12 a10 10 0 0 1 -10 10 h-2 v8 l-9 -8 h-29 a10 10 0 0 1 -10 -10 v-12 a10 10 0 0 1 10 -10 Z", fill: .bg, stroke: .fg, dash: [5, 4]),
                circle(88, 78, 3, fill: .fg),
                circle(98, 78, 3, fill: .fg),
                circle(108, 78, 3, fill: .fg),
            ])
        case .noResults:
            IlloDrawing(hue: .blue, shapes: [
                backdrop,
                line(90, 72, 110, 92, .line, width: 8),
                circle(72, 54, 26, fill: .paper, stroke: .line, width: 3),
                circle(72, 54, 18, fill: .bg),
                line(64, 54, 80, 54, .fg),
                sparkle(118, 36, r: 4, .fg),
                sparkle(40, 84, r: 3.5, .line),
            ])
        case .error:
            IlloDrawing(hue: .red, shapes: [
                backdrop,
                d(cloud(47, 76), fill: .paper, stroke: .line),
                line(54, 30, 108, 90, .fg, width: 3.5),
                circle(118, 88, 12, fill: .fg),
                line(118, 82, 118, 89, .paper, width: 3),
                circle(118, 94.5, 1.8, fill: .paper),
            ])
        case .allDone:
            IlloDrawing(hue: .green, shapes: [backdrop, rect(52, 20, 56, 82, rx: 7, fill: .paper, stroke: .line)]
                + [34, 54, 74].flatMap { (y: CGFloat) -> [IlloShape] in
                    [
                        rect(60, y, 12, 12, rx: 3, fill: .bg, stroke: .fg, width: 2),
                        d("M62.5 \(y + 6) l2.5 2.5 l5 -5", stroke: .fg, width: 2),
                        line(78, y + 6, 100, y + 6, .line),
                    ]
                }
                + [
                    sparkle(38, 32, .other(.amber)),
                    sparkle(124, 42, r: 4, .other(.pink)),
                    sparkle(36, 86, r: 4, .other(.blue)),
                    sparkle(122, 92, .other(.violet)),
                ])
        }
    }
}

// MARK: - SVG path data

/// The subset of SVG path data the drawings use (M L H V C Q A Z, absolute and relative), so the
/// iPhone draws the desktop's very paths. Elliptical arcs follow the SVG spec's endpoint-to-centre
/// conversion (SVG 1.1, F.6.5); the drawings never rotate an arc's axes.
enum SVGPath {
    static func parse(_ data: String) -> Path {
        var tokens = tokenize(data)[...]
        var path = Path()
        var current = CGPoint.zero
        var start = CGPoint.zero
        var command: Character = "M"
        func number() -> CGFloat {
            guard case let .number(n)? = tokens.popFirst() else { return 0 }
            return n
        }
        while let token = tokens.first {
            if case let .command(c) = token {
                command = c
                tokens.removeFirst()
                if c == "Z" || c == "z" {
                    path.closeSubpath()
                    current = start
                    continue
                }
            }
            let relative = command.isLowercase
            func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { relative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y) }
            switch command.uppercased() {
            case "M":
                current = point(number(), number())
                start = current
                path.move(to: current)
                command = relative ? "l" : "L" // later pairs are lines
            case "L":
                current = point(number(), number())
                path.addLine(to: current)
            case "H":
                let x = number()
                current = CGPoint(x: relative ? current.x + x : x, y: current.y)
                path.addLine(to: current)
            case "V":
                let y = number()
                current = CGPoint(x: current.x, y: relative ? current.y + y : y)
                path.addLine(to: current)
            case "C":
                let c1 = point(number(), number()), c2 = point(number(), number()), end = point(number(), number())
                path.addCurve(to: end, control1: c1, control2: c2)
                current = end
            case "Q":
                let c = point(number(), number()), end = point(number(), number())
                path.addQuadCurve(to: end, control: c)
                current = end
            case "A":
                let rx = number(), ry = number()
                _ = number() // x-axis rotation: always 0 in the drawings
                let large = number() != 0, sweep = number() != 0
                let end = point(number(), number())
                addArc(&path, from: current, to: end, rx: rx, ry: ry, large: large, sweep: sweep)
                current = end
            default:
                tokens.removeFirst() // unknown: skip it
            }
        }
        return path
    }

    /// SVG 1.1 F.6.5 with φ = 0: the ellipse's centre and angles from the arc's endpoints.
    static func addArc(_ path: inout Path, from p1: CGPoint, to p2: CGPoint, rx rx0: CGFloat, ry ry0: CGFloat, large: Bool, sweep: Bool) {
        guard rx0 != 0, ry0 != 0, p1 != p2 else {
            path.addLine(to: p2)
            return
        }
        var rx = abs(rx0), ry = abs(ry0)
        let x1p = (p1.x - p2.x) / 2, y1p = (p1.y - p2.y) / 2
        let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
        if lambda > 1 {
            rx *= lambda.squareRoot()
            ry *= lambda.squareRoot()
        }
        let num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
        let den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
        let coef = (large != sweep ? 1 : -1) * max(0, num / den).squareRoot()
        let cxp = coef * rx * y1p / ry, cyp = -coef * ry * x1p / rx
        let center = CGPoint(x: cxp + (p1.x + p2.x) / 2, y: cyp + (p1.y + p2.y) / 2)
        let theta1 = atan2((y1p - cyp) / ry, (x1p - cxp) / rx)
        let theta2 = atan2((-y1p - cyp) / ry, (-x1p - cxp) / rx)
        var delta = theta2 - theta1
        if sweep, delta < 0 { delta += 2 * .pi }
        if !sweep, delta > 0 { delta -= 2 * .pi }
        // A unit circle, scaled to the ellipse and moved to its centre; angles grow with `sweep`.
        let transform = CGAffineTransform(translationX: center.x, y: center.y).scaledBy(x: rx, y: ry)
        path.addArc(center: .zero, radius: 1, startAngle: .radians(theta1), endAngle: .radians(theta1 + delta), clockwise: delta < 0, transform: transform)
    }

    enum Token: Equatable {
        case command(Character)
        case number(CGFloat)
    }

    static func tokenize(_ data: String) -> [Token] {
        var out: [Token] = []
        var number = ""
        func flush() {
            if let n = Double(number) { out.append(.number(CGFloat(n))) }
            number = ""
        }
        for ch in data {
            if ch.isLetter, ch != "e" {
                flush()
                out.append(.command(ch))
            } else if ch == "-" {
                // A minus starts a new number unless it follows an exponent.
                if !number.isEmpty, !number.hasSuffix("e") { flush() }
                number.append(ch)
            } else if ch.isNumber || ch == "." || ch == "e" {
                if ch == ".", number.contains("."), !number.contains("e") { flush() }
                number.append(ch)
            } else {
                flush()
            }
        }
        flush()
        return out
    }
}
