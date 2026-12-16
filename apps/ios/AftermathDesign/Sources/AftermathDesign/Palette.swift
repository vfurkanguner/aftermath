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

/// One scheme's colours: Rovenue's Calm design system (`Design System.md` §3, the iPhone redesign
/// of 2026-12-16), monochrome and content-first. `graphite` is the dark scheme and `daylight` the
/// light one (the names stay: §3.8 calls the monochrome theme "graphite").
///
/// The surfaces step up in lightness (dark) instead of casting shadows: `bg` (canvas) → `subtle`
/// (grouped lists) → `elevated` (cards, sheets) → `hover` (secondary fills, pills) → `active`
/// (selected) → `pressed`. The primary (`tint`) is the inverse of the canvas; blue is only for links.
public struct Palette: Equatable, Sendable {
    /// The canvas (`--bg-canvas`).
    public let bg: RGB
    /// Grouped lists and secondary sections (`--bg-subtle`).
    public let subtle: RGB
    /// Cards, sheets, modals (`--bg-elevated`).
    public let elevated: RGB
    /// The fill of secondary buttons, neutral pills and fields (`--bg-hover`).
    public let hover: RGB
    /// A selected row or tile (`--bg-active`).
    public let active: RGB
    /// A pressed secondary, a switch that is off (`--bg-pressed`).
    public let pressed: RGB
    /// Dividers and card edges (`--border-hairline`, translucent).
    public let hairline: RGB
    /// Unchecked controls, an outlined bubble, emphasis (`--border-strong`, translucent).
    public let hairlineStrong: RGB
    /// Titles and body (`--text-primary`).
    public let text: RGB
    /// Supporting text, the second line of a two-tone title (`--text-secondary`).
    public let textSecondary: RGB
    /// Meta, timestamps, placeholders (`--text-tertiary`, still AA).
    public let textTertiary: RGB
    /// A disabled control's label only (`--text-disabled`, exempt from AA).
    public let textDisabled: RGB
    /// Inactive navigation icons (`--icon-muted`).
    public let iconMuted: RGB
    /// Links and selected labels (`--accent-text`): the one blue.
    public let link: RGB
    /// The primary: the inverse fill of a primary button, Send, a switch that is on
    /// (`--primary-bg`), and the app's control tint.
    public let tint: RGB
    /// A pressed primary (`--primary-bg-pressed`).
    public let tintPressed: RGB
    /// Text and icons on the primary (`--primary-fg`), and on `dangerFill`.
    public let onTint: RGB
    /// Danger behind `onTint` text (a destructive primary button: `--status-danger-solid`).
    public let dangerFill: RGB
    /// "Needs you": the warning solid fill (`--status-warning-solid`) and the text on it.
    public let warningSolid: RGB
    public let onWarningSolid: RGB
    /// The selected segment of a segmented control (`--control-segment-selected`).
    public let segmentSelected: RGB
    /// A switch's knob when off (`--control-knob`).
    public let knob: RGB
    /// The Claude mark's orange (agent chips): a fixed brand colour, deeper on light.
    public let brandClaude: RGB
    /// The shadow under a lifted thing (toast, splash mark, a floating composer).
    public let shadow: RGB
    public let status: [StatusTone: StatusColors]
    /// The categorical palette (`--hue-*`), the tint mixed over `surface` as the CSS mixes it.
    public let hues: [Hue: HueColors]

    // The names views used before Calm, kept as aliases of their Calm roles.

    /// A card, a sheet: `elevated`.
    public var surface: RGB { elevated }
    /// A secondary fill, a chip, a field: `hover`.
    public var surface2: RGB { hover }
    /// A divider or edge: `hairline`.
    public var border: RGB { hairline }
    /// Meta and secondary lines: `textTertiary`.
    public var textMuted: RGB { textTertiary }
    /// A primary button's fill: `tint`.
    public var tintFill: RGB { tint }
    /// A selected row or chip: `active`.
    public var selection: RGB { active }

    public func status(_ tone: StatusTone) -> StatusColors { status[tone]! }
    public func hue(_ hue: Hue) -> HueColors { hues[hue]! }

    /// The illustrations' line, paper and shade (`--illo-line/paper/shade`).
    public var illoLine: RGB { textMuted }
    public var illoPaper: RGB { surface }
    public var illoShade: RGB { surface2 }

    /// Calm dark.
    public static let graphite: Palette = {
        let elevated = RGB(hex: 0x1C1C1E)
        let hover = RGB(hex: 0x232325)
        let text = RGB(hex: 0xF5F5F7)
        let textSecondary = RGB(hex: 0xAEAEB2)
        let textTertiary = RGB(hex: 0x98989D)
        let success = RGB(hex: 0x4ADE80)
        let danger = RGB(hex: 0xF87171)
        let fg: [StatusTone: RGB] = [
            .info: RGB(hex: 0x60A5FA),
            .success: success,
            .warning: RGB(hex: 0xFACC15),
            .danger: danger,
            .neutral: textTertiary,
            .running: textSecondary,
        ]
        return Palette(
            bg: RGB(hex: 0x0A0A0A), subtle: RGB(hex: 0x141414), elevated: elevated, hover: hover,
            active: RGB(hex: 0x2C2C2E), pressed: RGB(hex: 0x3A3A3C),
            hairline: RGB(hex: 0xFFFFFF, alpha: 0.08), hairlineStrong: RGB(hex: 0xFFFFFF, alpha: 0.16),
            text: text, textSecondary: textSecondary, textTertiary: textTertiary,
            textDisabled: RGB(hex: 0x636366), iconMuted: RGB(hex: 0x6E6E73),
            link: RGB(hex: 0x409CFF), tint: text, tintPressed: RGB(hex: 0xC7C7CC), onTint: RGB(hex: 0x0A0A0A),
            dangerFill: RGB(hex: 0xEF4444),
            warningSolid: RGB(hex: 0xFACC15), onWarningSolid: RGB(hex: 0x0A0A0A),
            segmentSelected: RGB(hex: 0x3A3A3C), knob: RGB(hex: 0xFFFFFF),
            brandClaude: RGB(hex: 0xD97757), shadow: RGB(hex: 0x000000, alpha: 0.6),
            status: statuses(fg, mix: 14, edge: 30, surface: elevated, neutral: hover),
            hues: hues([
                .blue: RGB(hex: 0x8CC4FF), .teal: RGB(hex: 0x5EE0C8), .green: success,
                .amber: RGB(hex: 0xF2D26A), .orange: RGB(hex: 0xFDB27A), .red: danger,
                .pink: RGB(hex: 0xF9A8CF), .violet: RGB(hex: 0xC4B0FF),
            ], mix: 16, surface: elevated)
        )
    }()

    /// Calm light.
    public static let daylight: Palette = {
        let elevated = RGB(hex: 0xFFFFFF)
        let hover = RGB(hex: 0xF0F0F2)
        let text = RGB(hex: 0x0A0A0A)
        let textSecondary = RGB(hex: 0x55555A)
        let textTertiary = RGB(hex: 0x66666B)
        let success = RGB(hex: 0x12703A)
        let danger = RGB(hex: 0xC81E1E)
        let fg: [StatusTone: RGB] = [
            .info: RGB(hex: 0x1D4ED8),
            .success: success,
            .warning: RGB(hex: 0x8F5E00),
            .danger: danger,
            .neutral: textTertiary,
            .running: textSecondary,
        ]
        return Palette(
            bg: RGB(hex: 0xFFFFFF), subtle: RGB(hex: 0xF5F5F7), elevated: elevated, hover: hover,
            active: RGB(hex: 0xE8E8EB), pressed: RGB(hex: 0xDCDCE0),
            hairline: RGB(hex: 0x000000, alpha: 0.08), hairlineStrong: RGB(hex: 0x000000, alpha: 0.14),
            text: text, textSecondary: textSecondary, textTertiary: textTertiary,
            textDisabled: RGB(hex: 0xA1A1A6), iconMuted: RGB(hex: 0x86868B),
            link: RGB(hex: 0x0066CC), tint: text, tintPressed: RGB(hex: 0x3A3A3C), onTint: RGB(hex: 0xFFFFFF),
            dangerFill: RGB(hex: 0xDC2626),
            warningSolid: RGB(hex: 0xFFB800), onWarningSolid: RGB(hex: 0x0A0A0A),
            segmentSelected: RGB(hex: 0xFFFFFF), knob: RGB(hex: 0xFFFFFF),
            brandClaude: RGB(hex: 0xB5532F), shadow: RGB(hex: 0x000000, alpha: 0.12),
            status: statuses(fg, mix: 10, edge: 24, surface: elevated, neutral: hover),
            hues: hues([
                .blue: RGB(hex: 0x1D5FA0), .teal: RGB(hex: 0x0F6E66), .green: success,
                .amber: RGB(hex: 0x6B5300), .orange: RGB(hex: 0xB4460A), .red: danger,
                .pink: RGB(hex: 0xB61F63), .violet: RGB(hex: 0x6D3FD1),
            ], mix: 13, surface: elevated)
        )
    }()

    private static func hues(_ fg: [Hue: RGB], mix: Double, surface: RGB) -> [Hue: HueColors] {
        fg.mapValues { HueColors(fg: $0, bg: $0.mix(mix, surface)) }
    }

    /// A tone's soft fill is its ink mixed over the card (`-bg`, opaque so contrast can be checked),
    /// its edge the ink at `edge` percent (`-border`). Neutral is the `hover` pill (§10 StatePill).
    private static func statuses(_ fg: [StatusTone: RGB], mix: Double, edge: Double, surface: RGB, neutral: RGB) -> [StatusTone: StatusColors] {
        var out: [StatusTone: StatusColors] = [:]
        for (tone, f) in fg {
            if tone == .neutral || tone == .running {
                out[tone] = StatusColors(fg: f, bg: neutral, border: f.opacity(edge / 100))
            } else {
                out[tone] = StatusColors(fg: f, bg: f.mix(mix, surface), border: f.opacity(edge / 100))
            }
        }
        return out
    }
}
