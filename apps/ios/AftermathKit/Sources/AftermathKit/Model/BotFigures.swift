import Foundation

// The bots' figures and colours, worked out from the desktop's (`apps/web/src/bots/bot-figures.ts`): change them there.

/// How a bot looks: one of twelve figures, in one of eight colours.
public struct BotLook: Codable, Hashable, Sendable {
    public var shape: String
    public var hue: Int

    public init(shape: String, hue: Int) {
        self.shape = shape
        self.hue = hue
    }
}

/// A piece of a figure in a square of 100. `tone`: `l`ight, `m`iddle or `d`ark, the ground showing through.
public struct BotPiece: Hashable, Sendable {
    public let tone: Character
    public let path: String
}

public struct BotHue: Hashable, Sendable {
    public let hue: Int
    public let name: String
    public let dark: UInt32
    public let mid: UInt32
    public let light: UInt32
    public let dot: UInt32
}

public enum BotFigures {
    public static let corner = 23.6
    public static let shapes = [
        "bowls",
        "arcs",
        "blades",
        "moon",
        "bubble",
        "waves",
        "dots",
        "tiles",
        "halves",
        "peak",
        "wheel",
        "bars",
    ]
    private static let paths: [String: String] = [
        "bowls": "lM14.59 14.59A35.41 35.41 0 0 0 85.41 14.59Z|mM28.12 50A21.88 21.88 0 0 0 71.88 50Z|lM36.47 71.88A13.53 13.53 0 0 0 63.53 71.88Z",
        "arcs": "mM14.59 85.41H85.41A70.82 70.82 0 0 0 14.59 14.59Z|lM14.59 85.41H58.36A43.77 43.77 0 0 0 14.59 41.64Z|dM14.59 85.41H41.64A27.05 27.05 0 0 0 14.59 58.36Z",
        "blades": "lM58.36 14.59L58.36 41.64L14.59 41.64A27.05 27.05 0 0 1 41.64 14.59Z|mM85.41 58.36L58.36 58.36L58.36 14.59A27.05 27.05 0 0 1 85.41 41.64Z|lM41.64 85.41L41.64 58.36L85.41 58.36A27.05 27.05 0 0 1 58.36 85.41Z|mM14.59 41.64L41.64 41.64L41.64 85.41A27.05 27.05 0 0 1 14.59 58.36Z",
        "moon": "lM14.59 50a35.41 35.41 0 1 0 70.82 0a35.41 35.41 0 1 0 -70.82 0Z|dM37.68 40.44a21.88 21.88 0 1 0 43.77 0a21.88 21.88 0 1 0 -43.77 0Z|mM51.95 34.53a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z",
        "bubble": "lM14.59 50a35.41 35.41 0 1 0 70.82 0a35.41 35.41 0 1 0 -70.82 0Z|lM14.59 50h35.41v35.41h-35.41Z|dM28.12 50a21.88 21.88 0 1 0 43.77 0a21.88 21.88 0 1 0 -43.77 0Z|mM36.47 50a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z",
        "waves": "lM14.59 50A21.88 21.88 0 0 1 58.36 50Z|mM58.36 50A13.53 13.53 0 0 0 85.41 50Z",
        "dots": "lM14.59 36.47a21.88 21.88 0 1 0 43.77 0a21.88 21.88 0 1 0 -43.77 0Z|mM58.36 71.88a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z|mM63.53 28.12a8.36 8.36 0 1 0 16.72 0a8.36 8.36 0 1 0 -16.72 0Z|mM14.59 77.05a8.36 8.36 0 1 0 16.72 0a8.36 8.36 0 1 0 -16.72 0Z",
        "tiles": "lM14.59 14.59H58.36A43.77 43.77 0 0 1 14.59 58.36Z|mM58.36 14.59h27.05v43.77h-27.05Z|mM14.59 58.36h43.77v27.05h-43.77Z|lM58.36 71.88a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z",
        "halves": "lM50 14.59A35.41 35.41 0 0 0 50 85.41Z|mM50 28.12A21.88 21.88 0 0 1 50 71.88Z|lM71.88 36.47A13.53 13.53 0 0 1 71.88 63.53Z",
        "peak": "lM50 14.59L63.53 58.36H36.47Z|mM36.47 58.36H63.53L71.88 85.41H28.12Z",
        "wheel": "lM58.36 58.36H14.59A43.77 43.77 0 0 1 58.36 14.59Z|lM58.36 58.36H85.41A27.05 27.05 0 0 1 58.36 85.41Z|mM58.36 58.36H85.41A27.05 27.05 0 0 0 58.36 31.31Z|mM58.36 58.36H31.31A27.05 27.05 0 0 0 58.36 85.41Z",
        "bars": "lM28.12 14.59h43.77a13.53 13.53 0 0 1 0 27.05h-43.77a13.53 13.53 0 0 1 0 -27.05Z|mM28.12 58.36h16.72a13.53 13.53 0 0 1 0 27.05h-16.72a13.53 13.53 0 0 1 0 -27.05Z|lM63.53 71.88a8.36 8.36 0 1 0 16.72 0a8.36 8.36 0 1 0 -16.72 0Z",
    ]
    public static let hues = [
        BotHue(hue: 162, name: "Green", dark: 0x0E3625, mid: 0x2C8E66, light: 0xAAE4C6, dot: 0x63C095),
        BotHue(hue: 205, name: "Teal", dark: 0x00353B, mid: 0x008C99, light: 0x9BE3EB, dot: 0x3FBFCC),
        BotHue(hue: 256, name: "Blue", dark: 0x1A2E49, mid: 0x4D7CBA, light: 0xB6D7FF, dot: 0x7CADEF),
        BotHue(hue: 296, name: "Violet", dark: 0x302846, mid: 0x806CB4, light: 0xD8CBFF, dot: 0xB19CE8),
        BotHue(hue: 340, name: "Pink", dark: 0x402236, mid: 0xA55F8F, light: 0xF6C2E3, dot: 0xD98FC1),
        BotHue(hue: 4, name: "Rose", dark: 0x44212B, mid: 0xAF5C73, light: 0xFEC1CF, dot: 0xE58DA3),
        BotHue(hue: 52, name: "Orange", dark: 0x432512, mid: 0xAD6638, light: 0xFBC8A9, dot: 0xE29668),
        BotHue(hue: 85, name: "Gold", dark: 0x3A2B07, mid: 0x98741A, light: 0xEAD19E, dot: 0xCBA553),
    ]
    /// Off, or without a name yet.
    public static let grey = BotHue(hue: 0, name: "Grey", dark: 0x232325, mid: 0x434347, light: 0x6C6C72, dot: 0x6C6C72)

    public static func hue(_ look: BotLook, grey: Bool = false) -> BotHue {
        grey ? self.grey : hues.first { $0.hue == look.hue } ?? hues[0]
    }

    public static func pieces(_ look: BotLook) -> [BotPiece] {
        (paths[look.shape] ?? paths["bowls"]!).split(separator: "|").map { BotPiece(tone: $0.first!, path: String($0.dropFirst())) }
    }
}

/// One stroke of a piece's outline.
public enum BotStroke: Equatable, Sendable {
    case move(CGPoint)
    case line(CGPoint)
    case curve(CGPoint, CGPoint, CGPoint)
    case close
}

public extension BotPiece {
    /// The outline: straight lines, and round arcs as curves of a quarter at most.
    var strokes: [BotStroke] {
        let words = path.replacingOccurrences(of: "([A-Za-z])", with: " $1 ", options: .regularExpression).split(whereSeparator: { $0 == " " || $0 == "," })
        var out: [BotStroke] = []
        var at = CGPoint.zero, start = CGPoint.zero
        var i = 0
        var command: Character = "M"
        func next() -> Double {
            defer { i += 1 }
            return i < words.count ? Double(words[i]) ?? 0 : 0
        }
        func to(_ p: CGPoint) {
            out.append(.line(p))
            at = p
        }
        while i < words.count {
            if let c = words[i].first, c.isLetter {
                command = c
                i += 1
                if c == "Z" || c == "z" {
                    out.append(.close)
                    at = start
                    continue
                }
            }
            let relative = command.isLowercase
            func point() -> CGPoint {
                let x = next(), y = next()
                return relative ? CGPoint(x: at.x + x, y: at.y + y) : CGPoint(x: x, y: y)
            }
            switch command.uppercased() {
            case "M":
                at = point()
                start = at
                out.append(.move(at))
            case "L": to(point())
            case "H":
                let x = next()
                to(CGPoint(x: relative ? at.x + x : x, y: at.y))
            case "V":
                let y = next()
                to(CGPoint(x: at.x, y: relative ? at.y + y : y))
            case "A":
                let r = next()
                _ = (next(), next())
                let large = next() != 0, sweep = next() != 0
                let end = point()
                out += Self.arc(from: at, to: end, r, large: large, sweep: sweep)
                at = end
            default: return out
            }
        }
        return out
    }

    private static func arc(from a: CGPoint, to b: CGPoint, _ radius: Double, large: Bool, sweep: Bool) -> [BotStroke] {
        let ax = Double(a.x), ay = Double(a.y), bx = Double(b.x), by = Double(b.y)
        let dx = (bx - ax) / 2, dy = (by - ay) / 2
        let half = (dx * dx + dy * dy).squareRoot()
        guard half > 0 else { return [] }
        let r = max(radius, half)
        let up = (r * r - half * half).squareRoot() / half * (large == sweep ? -1 : 1)
        let cx = ax + dx - dy * up, cy = ay + dy + dx * up
        let first: Double = atan2(ay - cy, ax - cx), last: Double = atan2(by - cy, bx - cx)
        var turn = last - first
        if sweep, turn <= 0 { turn += 2 * Double.pi }
        if !sweep, turn >= 0 { turn -= 2 * Double.pi }
        let count = max(1, Int((abs(turn) / (Double.pi / 2) - 0.0001).rounded(.up)))
        let step = turn / Double(count)
        let quarter: Double = tan(step / 4)
        let k = 4 / 3 * quarter * r
        return (0 ..< count).map { n in
            let t = first + step * Double(n), u = first + step * Double(n + 1)
            let ct: Double = cos(t), st: Double = sin(t), cu: Double = cos(u), su: Double = sin(u)
            let end = n == count - 1 ? b : CGPoint(x: cx + r * cu, y: cy + r * su)
            return .curve(CGPoint(x: cx + r * ct - k * st, y: cy + r * st + k * ct), CGPoint(x: cx + r * cu + k * su, y: cy + r * su - k * cu), end)
        }
    }
}

/// Someone without a picture: their first letters, in a colour that stays theirs.
public struct BotFace: Equatable, Sendable {
    public let letters: String
    public let hue: BotHue

    public init(name: String, seed: String) {
        let words = name.split(whereSeparator: \.isWhitespace)
        letters = (words.prefix(1) + words.dropFirst().suffix(1)).map { $0.prefix(1).uppercased() }.joined()
        hue = BotFigures.hues[Int(seed.unicodeScalars.reduce(UInt32(7)) { $0 &* 31 &+ $1.value } % UInt32(BotFigures.hues.count))]
    }
}
