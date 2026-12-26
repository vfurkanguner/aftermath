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

/// How a piece of work is going. Each state has one flat shape and one colour, the same everywhere:
/// a turning blue pinwheel, a yellow star, a green circle, a grey bar, a coral triangle.
public enum WorkState: String, CaseIterable, Sendable {
    case working, needsYou, done, queued, failed
}

/// One tone's three colours: `fg` text and icons (≥ 4.5:1 on `bg` and on `surface`), `bg` a quiet
/// fill, `border` a hairline.
public struct StatusColors: Equatable, Sendable {
    public let fg: RGB
    public let bg: RGB
    public let border: RGB
}

/// One scheme's colours (the flat iPhone design of 2026-12-24): greys, warm white text, and colour
/// only where work has a state. `graphite` is the dark scheme and `daylight` the light one.
///
/// The surfaces step up in lightness (dark) instead of casting shadows: `bg` (canvas) → `subtle`
/// (grouped lists) → `elevated` (cards, sheets) → `hover` (secondary fills, pills) → `active`
/// (selected) → `pressed`. The primary (`tint`) is the inverse of the canvas; `action` is the one blue button on a screen.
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
    /// The screen's main action button and the tab bar's count: Apple blue, and nothing else.
    public let action: RGB
    public let actionPressed: RGB
    public let onAction: RGB
    /// A switch that is on, and an account's avatar.
    public let on: RGB
    public let avatar: RGB
    /// The ink on a light state colour (the avatar's letters, the paused dictation frame).
    public let ink: RGB
    /// How work is going, as the colour of its shape (`StateShape`).
    public let states: [WorkState: RGB]
    /// Danger behind `onTint` text (a destructive primary button: `--status-danger-solid`).
    public let dangerFill: RGB
    /// "Needs you" (no yellow, Calm v2): the neutral `hover` fill and the primary text on it. The
    /// names stay so call sites keep compiling; pair them with a `hairlineStrong` edge.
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
    public func state(_ state: WorkState) -> RGB { states[state]! }

    /// The dark scheme (the flat iPhone design of 2026-12-24): a dark grey canvas, lighter grey
    /// cards, warm white text. The name `graphite` stays for the call sites; `carbon` is the same.
    public static let graphite: Palette = {
        let elevated = RGB(hex: 0x2E2E2E)
        let hover = RGB(hex: 0x383838)
        let text = RGB(hex: 0xF6F4EF)
        let textSecondary = RGB(hex: 0xC9C7C2)
        let textTertiary = RGB(hex: 0xA6A4A0)
        let success = RGB(hex: 0x86D9A5)
        let danger = RGB(hex: 0xFF8F73)
        let hairline = RGB(hex: 0x3D3D3D)
        let hairlineStrong = RGB(hex: 0xFFFFFF, alpha: 0.14)
        let fg: [StatusTone: RGB] = [
            .info: RGB(hex: 0x8FBCF7),
            .success: success,
            .warning: text, // no yellow: "needs you" is a neutral mark
            .danger: danger,
            .neutral: textTertiary,
            .running: textSecondary,
        ]
        let white = RGB(hex: 0xFFFFFF)
        let black = RGB(hex: 0x000000)
        return Palette(
            bg: RGB(hex: 0x222222), subtle: elevated, elevated: elevated, hover: hover,
            active: RGB(hex: 0x565656), pressed: RGB(hex: 0x484848),
            hairline: hairline, hairlineStrong: hairlineStrong,
            text: text, textSecondary: textSecondary, textTertiary: textTertiary,
            textDisabled: RGB(hex: 0x7B7976), iconMuted: RGB(hex: 0x8A8884),
            link: RGB(hex: 0x8FBCF7), tint: text, tintPressed: RGB(hex: 0xD6D4CF), onTint: RGB(hex: 0x191919),
            action: RGB(hex: 0x0A84FF), actionPressed: RGB(hex: 0x0070E0), onAction: white,
            on: RGB(hex: 0x86D9A5), avatar: RGB(hex: 0xBFA6F5), ink: RGB(hex: 0x191919),
            states: [.working: RGB(hex: 0x8FBCF7), .needsYou: RGB(hex: 0xFFCB3D), .done: success, .queued: RGB(hex: 0x7B7976), .failed: danger],
            dangerFill: danger,
            warningSolid: hover, onWarningSolid: text,
            segmentSelected: text, knob: RGB(hex: 0xFFFFFF),
            brandClaude: RGB(hex: 0xD97757), shadow: black.opacity(0.6),
            status: statuses(fg, mix: 14, edge: 30, surface: elevated, neutral: hover, needsEdge: hairlineStrong)
        )
    }()

    /// The Carbon palette (Calm dark), by its design name.
    public static var carbon: Palette { graphite }

    /// Calm light.
    public static let daylight: Palette = {
        let elevated = RGB(hex: 0xF4F4F5)
        let hover = RGB(hex: 0xEAEAEC)
        let text = RGB(hex: 0x0A0A0A)
        let textSecondary = RGB(hex: 0x55555A)
        let textTertiary = RGB(hex: 0x636368)
        let success = RGB(hex: 0x12703A)
        let danger = RGB(hex: 0xC81E1E)
        let hairlineStrong = RGB(hex: 0x000000, alpha: 0.14)
        let fg: [StatusTone: RGB] = [
            .info: RGB(hex: 0x1D4ED8),
            .success: success,
            .warning: text, // no yellow: "needs you" is a neutral mark
            .danger: danger,
            .neutral: textTertiary,
            .running: textSecondary,
        ]
        let white = RGB(hex: 0xFFFFFF)
        let black = RGB(hex: 0x000000)
        return Palette(
            bg: RGB(hex: 0xFFFFFF), subtle: elevated, elevated: elevated, hover: hover,
            active: RGB(hex: 0xD6D6DA), pressed: RGB(hex: 0xDCDCE0),
            hairline: RGB(hex: 0x000000, alpha: 0.08), hairlineStrong: hairlineStrong,
            text: text, textSecondary: textSecondary, textTertiary: textTertiary,
            textDisabled: RGB(hex: 0xA1A1A6), iconMuted: RGB(hex: 0x86868B),
            link: RGB(hex: 0x0066CC), tint: text, tintPressed: RGB(hex: 0x3A3A3C), onTint: RGB(hex: 0xFFFFFF),
            action: RGB(hex: 0x007AFF), actionPressed: RGB(hex: 0x0062CC), onAction: white,
            on: RGB(hex: 0x34A864), avatar: RGB(hex: 0xBFA6F5), ink: RGB(hex: 0x191919),
            states: [.working: RGB(hex: 0x3B7DD8), .needsYou: RGB(hex: 0xB98500), .done: RGB(hex: 0x2F9E5B), .queued: RGB(hex: 0x86868B), .failed: RGB(hex: 0xE0563A)],
            dangerFill: RGB(hex: 0xDC2626),
            warningSolid: hover, onWarningSolid: text,
            segmentSelected: text, knob: RGB(hex: 0xFFFFFF),
            brandClaude: RGB(hex: 0xB5532F), shadow: black.opacity(0.12),
            status: statuses(fg, mix: 8, edge: 24, surface: elevated, neutral: hover, needsEdge: hairlineStrong)
        )
    }()


    /// A tone's soft fill is its ink mixed over the card (`-bg`, opaque so contrast can be checked),
    /// its edge the ink at `edge` percent (`-border`). Neutral and running are the `hover` pill
    /// (§10 StatePill); warning ("needs you", no yellow) is the `hover` pill with a strong hairline.
    private static func statuses(_ fg: [StatusTone: RGB], mix: Double, edge: Double, surface: RGB, neutral: RGB, needsEdge: RGB) -> [StatusTone: StatusColors] {
        var out: [StatusTone: StatusColors] = [:]
        for (tone, f) in fg {
            switch tone {
            case .warning:
                out[tone] = StatusColors(fg: f, bg: neutral, border: needsEdge)
            case .neutral, .running:
                out[tone] = StatusColors(fg: f, bg: neutral, border: f.opacity(edge / 100))
            default:
                out[tone] = StatusColors(fg: f, bg: f.mix(mix, surface), border: f.opacity(edge / 100))
            }
        }
        return out
    }
}
