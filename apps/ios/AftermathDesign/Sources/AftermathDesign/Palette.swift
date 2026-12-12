import Foundation

/// An sRGB colour, 0…1 per channel. Colour values are written in this file only: views take
/// `Theme` colours, and `ThemeLintTests` fails on a raw colour anywhere in `App/`.
public struct RGB: Equatable, Sendable {
    public let r: Double
    public let g: Double
    public let b: Double
    public let a: Double

    public init(_ r: Double, _ g: Double, _ b: Double, alpha: Double = 1) {
        self.r = r
        self.g = g
        self.b = b
        a = alpha
    }

    /// `0xRRGGBB`, as written in `apps/web/src/styles.css`.
    public init(hex: UInt32, alpha: Double = 1) {
        self.init(Double((hex >> 16) & 0xFF) / 255, Double((hex >> 8) & 0xFF) / 255, Double(hex & 0xFF) / 255, alpha: alpha)
    }

    /// CSS `color-mix(in srgb, self p%, other)`: `p` of this colour, the rest of `other`.
    public func mix(_ percent: Double, _ other: RGB) -> RGB {
        let p = percent / 100
        return RGB(r * p + other.r * (1 - p), g * p + other.g * (1 - p), b * p + other.b * (1 - p), alpha: a * p + other.a * (1 - p))
    }

    public func opacity(_ alpha: Double) -> RGB { RGB(r, g, b, alpha: alpha) }

    /// WCAG relative luminance.
    public var luminance: Double {
        func lin(_ c: Double) -> Double { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    /// WCAG contrast ratio of two opaque colours (1…21).
    public func contrast(_ other: RGB) -> Double {
        let (hi, lo) = (max(luminance, other.luminance), min(luminance, other.luminance))
        return (hi + 0.05) / (lo + 0.05)
    }
}

/// The status tones of the design system (`--status-{tone}-*`): `info` (link), `success`,
/// `warning`, `danger`, `neutral` (muted, no judgement), `running` (work in progress: the
/// palette's violet, `--hue-violet-fg`, since UI 8).
public enum StatusTone: String, CaseIterable, Sendable {
    case info, success, warning, danger, neutral, running
}

/// One tone's three colours: `fg` text and icons (≥ 4.5:1 on `bg` and on `surface`), `bg` a quiet
/// fill, `border` a hairline.
public struct StatusColors: Equatable, Sendable {
    public let fg: RGB
    public let bg: RGB
    public let border: RGB
}

/// The categorical palette (UI 8, `--hue-*`): eight hues that say *which one* (a kind of
/// thing, an illustration), not *how it is*. Ported for the iPhone's illustrations (UI 9).
public enum Hue: String, CaseIterable, Sendable {
    case blue, teal, green, amber, orange, red, pink, violet
}

/// One hue's ink (`--hue-{hue}-fg`) and its soft tint over the surface (`--hue-{hue}-bg`).
public struct HueColors: Equatable, Sendable {
    public let fg: RGB
    public let bg: RGB
}

/// One scheme's colours, ported from `apps/web/src/styles.css`: Graphite (the default dark theme)
/// and Daylight (the light one). The status colours are derived exactly as the CSS derives them.
public struct Palette: Equatable, Sendable {
    public let bg: RGB
    public let surface: RGB
    public let surface2: RGB
    public let border: RGB
    public let text: RGB
    public let textMuted: RGB
    public let link: RGB
    /// The accent: focus, a switch that is on, a selected chip.
    public let tint: RGB
    /// The accent behind `onTint` text (a primary button).
    public let tintFill: RGB
    public let onTint: RGB
    /// Danger behind `onTint` text (a destructive primary button).
    public let dangerFill: RGB
    /// The Claude mark's orange (agent chips): a fixed brand colour, deeper on light.
    public let brandClaude: RGB
    /// A selected row or chip, quietly (`--selection`).
    public let selection: RGB
    /// The shadow under a lifted thing (toast, splash mark).
    public let shadow: RGB
    public let status: [StatusTone: StatusColors]
    /// The categorical palette (`--hue-*`), the tint mixed over `surface` as the CSS mixes it.
    public let hues: [Hue: HueColors]

    public func status(_ tone: StatusTone) -> StatusColors { status[tone]! }
    public func hue(_ hue: Hue) -> HueColors { hues[hue]! }

    /// The illustrations' line, paper and shade (`--illo-line/paper/shade`).
    public var illoLine: RGB { textMuted }
    public var illoPaper: RGB { surface }
    public var illoShade: RGB { surface2 }

    /// Graphite (`:root` in styles.css).
    public static let graphite: Palette = {
        let surface = RGB(hex: 0x1A1A1A)
        let border = RGB(hex: 0x2A2A2A)
        let text = RGB(hex: 0xECECEC)
        let textMuted = RGB(hex: 0x9B9B9B)
        let link = RGB(hex: 0x7CACF8)
        let tint = RGB(hex: 0x0A84FF)
        let dangerText = RGB(hex: 0xF26969)
        let fg: [StatusTone: RGB] = [
            .info: link,
            .success: RGB(hex: 0x22C55E),
            .warning: RGB(hex: 0xF59E0B),
            .danger: dangerText.mix(75, text),
            .neutral: textMuted,
            .running: RGB(hex: 0xC4B5FD),
        ]
        let surface2 = RGB(hex: 0x232323)
        return Palette(
            bg: RGB(hex: 0x0D0D0D), surface: surface, surface2: surface2, border: border,
            text: text, textMuted: textMuted, link: link, tint: tint,
            tintFill: RGB(hex: 0x0071E3), onTint: RGB(hex: 0xFFFFFF), dangerFill: RGB(hex: 0xC62828),
            brandClaude: RGB(hex: 0xD97757), selection: RGB(hex: 0x0A84FF, alpha: 0.18),
            shadow: RGB(hex: 0x000000, alpha: 0.45),
            status: statuses(fg, mix: 14, surface: surface, surface2: surface2, border: border),
            hues: hues([
                .blue: RGB(hex: 0x7CACF8), .teal: RGB(hex: 0x5EEAD4), .green: RGB(hex: 0x22C55E),
                .amber: RGB(hex: 0xF59E0B), .orange: RGB(hex: 0xFDBA74), .red: dangerText.mix(75, text),
                .pink: RGB(hex: 0xF9A8D4), .violet: RGB(hex: 0xC4B5FD),
            ], mix: 14, surface: surface)
        )
    }()

    /// Daylight (`:root[data-scheme="light"]` + `[data-theme="daylight"]`).
    public static let daylight: Palette = {
        let surface = RGB(hex: 0xF7F7F8)
        let border = RGB(hex: 0xDEDEE2)
        let text = RGB(hex: 0x1D1D1F)
        let textMuted = RGB(hex: 0x67676C)
        let link = RGB(hex: 0x0066CC)
        let tint = RGB(hex: 0x007AFF)
        let fg: [StatusTone: RGB] = [
            .info: link.mix(88, text),
            .success: RGB(hex: 0x1A6E2F),
            .warning: RGB(hex: 0x9C4500),
            .danger: RGB(hex: 0xC4000F),
            .neutral: textMuted,
            .running: RGB(hex: 0x6D3FD1),
        ]
        let surface2 = RGB(hex: 0xECECEE)
        return Palette(
            bg: RGB(hex: 0xFFFFFF), surface: surface, surface2: surface2, border: border,
            text: text, textMuted: textMuted, link: link, tint: tint,
            tintFill: RGB(hex: 0x0071E3), onTint: RGB(hex: 0xFFFFFF), dangerFill: RGB(hex: 0xC62828),
            brandClaude: RGB(hex: 0xB5532F), selection: RGB(hex: 0x007AFF, alpha: 0.10),
            shadow: RGB(hex: 0x000000, alpha: 0.14),
            status: statuses(fg, mix: 10, surface: surface, surface2: surface2, border: border),
            hues: hues([
                .blue: link.mix(88, text), .teal: RGB(hex: 0x0F6B64), .green: RGB(hex: 0x1A6E2F),
                .amber: RGB(hex: 0x9C4500), .orange: RGB(hex: 0xA33208), .red: RGB(hex: 0xC4000F),
                .pink: RGB(hex: 0xB4185A), .violet: RGB(hex: 0x6D3FD1),
            ], mix: 10, surface: surface)
        )
    }()

    private static func hues(_ fg: [Hue: RGB], mix: Double, surface: RGB) -> [Hue: HueColors] {
        fg.mapValues { HueColors(fg: $0, bg: $0.mix(mix, surface)) }
    }

    private static func statuses(_ fg: [StatusTone: RGB], mix: Double, surface: RGB, surface2: RGB, border: RGB) -> [StatusTone: StatusColors] {
        var out: [StatusTone: StatusColors] = [:]
        for (tone, f) in fg {
            if tone == .neutral {
                out[tone] = StatusColors(fg: f, bg: surface2, border: border)
            } else {
                out[tone] = StatusColors(fg: f, bg: f.mix(mix, surface), border: f.mix(40, border))
            }
        }
        return out
    }
}
