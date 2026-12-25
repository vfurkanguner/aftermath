@testable import AftermathDesign
import XCTest

/// The phone's tokens (the flat design of 2026-12-24) and the contrast they keep.
final class ThemeTests: XCTestCase {
    private let palettes: [(String, Palette)] = [("graphite", .graphite), ("daylight", .daylight)]

    func testSpacingRadiusAndMotion() {
        XCTAssertEqual(Theme.Space.all, [2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64])
        XCTAssertEqual(Theme.Radius.all, [8, 12, 16, 26])
        XCTAssertEqual([Theme.Radius.field, Theme.Radius.sheet], [22, 38])
        XCTAssertEqual([Theme.Size.buttonLarge, Theme.Size.buttonSmall], [54, 42], "pill buttons")
        XCTAssertEqual([Theme.Size.tabBar, Theme.Size.tabBarSideInset, Theme.Size.tabBarBottomInset], [64, 28, 26], "the floating tab bar: height, side and bottom insets")
        XCTAssertEqual([Theme.Motion.fast, Theme.Motion.base, Theme.Motion.slow], [0.12, 0.18, 0.24])
    }

    func testIconSizesAreTheTokens() {
        XCTAssertEqual(IconSize.allCases.map(\.rawValue), [16, 20, 24, 26, 48])
    }

    func testReduceMotionTurnsAnimationOff() {
        XCTAssertNil(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: true))
        XCTAssertNotNil(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: false))
    }

    /// Dark is the approved canvas's; light is its adaptation.
    func testColoursAreTheDesigns() {
        let rows: [(String, KeyPath<Palette, RGB>, UInt32, UInt32)] = [
            ("canvas", \.bg, 0x222222, 0xFFFFFF),
            ("card", \.elevated, 0x2E2E2E, 0xF4F4F5),
            ("raised", \.hover, 0x383838, 0xEAEAEC),
            ("active", \.active, 0x565656, 0xD6D6DA),
            ("pressed", \.pressed, 0x484848, 0xDCDCE0),
            ("text", \.text, 0xF6F4EF, 0x0A0A0A),
            ("text secondary", \.textSecondary, 0xC9C7C2, 0x55555A),
            ("text tertiary", \.textTertiary, 0xA6A4A0, 0x636368),
            ("primary", \.tint, 0xF6F4EF, 0x0A0A0A),
            ("on primary", \.onTint, 0x191919, 0xFFFFFF),
            ("the main action, Apple blue", \.action, 0x0A84FF, 0x007AFF),
        ]
        for (role, key, dark, light) in rows {
            XCTAssertEqual(Palette.graphite[keyPath: key], RGB(hex: dark), "dark \(role)")
            XCTAssertEqual(Palette.daylight[keyPath: key], RGB(hex: light), "light \(role)")
        }
        XCTAssertEqual(WorkState.allCases.map { Palette.graphite.state($0) }, WorkState.allCases.map { state in
            let hex: UInt32 = switch state {
            case .working: 0x8FBCF7
            case .needsYou: 0xFFCB3D
            case .done: 0x86D9A5
            case .queued: 0x7B7976
            case .failed: 0xFF8F73
            }
            return RGB(hex: hex)
        })
    }

    /// AA in both schemes: every text role on every surface it sits on, and every fill's label.
    func testPairsPassAA() {
        for (name, p) in palettes {
            for (sname, s) in [("bg", p.bg), ("card", p.elevated), ("raised", p.hover)] {
                XCTAssertGreaterThanOrEqual(p.text.contrast(s), 7, "\(name) text on \(sname)")
                XCTAssertGreaterThanOrEqual(p.textSecondary.contrast(s), 4.5, "\(name) secondary on \(sname)")
                XCTAssertGreaterThanOrEqual(p.textTertiary.contrast(s), 4.5, "\(name) tertiary on \(sname)")
                XCTAssertGreaterThanOrEqual(p.link.contrast(s), 4.5, "\(name) link on \(sname)")
                XCTAssertGreaterThanOrEqual(p.status(.danger).fg.contrast(s), 4.5, "\(name) danger on \(sname)")
            }
            XCTAssertGreaterThanOrEqual(p.text.contrast(p.active), 4.5, "\(name) text on a selected row")
            XCTAssertGreaterThanOrEqual(p.text.contrast(p.pressed), 4.5, "\(name) text on a pressed fill")
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.tintPressed), 4.5, "\(name) on a pressed primary")
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.dangerFill), 4.5, "\(name) button text on danger")
            XCTAssertGreaterThanOrEqual(p.ink.contrast(p.avatar), 4.5, "\(name) an avatar's letters")
            // White on Apple's own blue: Apple's pairing, bold and at least 15 pt (AA for large text).
            XCTAssertGreaterThanOrEqual(p.onAction.contrast(p.action), 3, "\(name) main action")
            // Shapes are not text: 3:1 on the canvas.
            for state in WorkState.allCases {
                XCTAssertGreaterThanOrEqual(p.state(state).contrast(p.bg), 3, "\(name) \(state) shape on the canvas")
            }
            XCTAssertGreaterThanOrEqual(p.iconMuted.contrast(p.bg), 3, "\(name) inactive icon on the canvas")
        }
    }

    func testMessageSizesGrowAndTheDefaultIsNineteen() {
        XCTAssertEqual(MessageText.stops, MessageText.stops.sorted())
        XCTAssertEqual(MessageText.size(MessageText.standard), 19)
        XCTAssertEqual(MessageText.size(-3), MessageText.stops.first)
        XCTAssertEqual(MessageText.size(99), MessageText.stops.last)
    }

    func testMixIsCssColorMix() {
        let m = RGB(hex: 0xFFFFFF).mix(25, RGB(hex: 0x000000))
        XCTAssertEqual(m.r, 0.25, accuracy: 1e-9)
        XCTAssertEqual(RGB(hex: 0x000000).contrast(RGB(hex: 0xFFFFFF)), 21, accuracy: 0.01)
    }

    /// Guardrail 4 of the desktop: each status `fg` reads at 4.5:1 on its `bg` and on `surface`.
    func testEveryStatusToneReadsOnItsFillAndOnSurface() {
        for (name, p) in palettes {
            for tone in StatusTone.allCases {
                let s = p.status(tone)
                XCTAssertGreaterThanOrEqual(s.fg.contrast(s.bg), 4.5, "\(name) \(tone) fg on its bg")
                XCTAssertGreaterThanOrEqual(s.fg.contrast(p.surface), 4.5, "\(name) \(tone) fg on surface")
            }
        }
    }
}
