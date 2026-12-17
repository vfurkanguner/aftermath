@testable import AftermathDesign
import XCTest

/// The phone's tokens are the desktop's (design system § Tokens) and keep its contrast rules.
final class ThemeTests: XCTestCase {
    private let palettes: [(String, Palette)] = [("graphite", .graphite), ("daylight", .daylight)]

    func testSpacingRadiusAndMotionAreTheDesktopScale() {
        XCTAssertEqual(Theme.Space.all, [2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64])
        XCTAssertEqual(Theme.Radius.all, [8, 12, 16, 22], "Calm radius sm/md/lg/xl")
        XCTAssertEqual([Theme.Radius.field, Theme.Radius.sheet], [14, 28])
        XCTAssertEqual([Theme.Size.buttonLarge, Theme.Size.buttonSmall], [50, 36], "pill buttons")
        XCTAssertEqual([Theme.Size.tabBar, Theme.Size.tabBarSideInset, Theme.Size.tabBarBottomInset], [58, 40, 28], "the floating tab bar: height, side and bottom insets")
        XCTAssertEqual([Theme.Motion.fast, Theme.Motion.base, Theme.Motion.slow], [0.12, 0.18, 0.24])
        XCTAssertLessThanOrEqual(Theme.Motion.splash, 1.2, "the splash lasts at most 1.2 s")
    }

    func testIconSizesAreTheTokens() {
        XCTAssertEqual(IconSize.allCases.map(\.rawValue), [16, 20, 24, 30, 48])
    }

    func testReduceMotionTurnsAnimationOff() {
        XCTAssertNil(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: true))
        XCTAssertNotNil(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: false))
    }

    /// The Calm token table (spec 2026-12-16-ios-calm-redesign), dark then light.
    func testColoursAreTheCalmTokens() {
        let rows: [(String, KeyPath<Palette, RGB>, UInt32, UInt32)] = [
            ("canvas", \.bg, 0x000000, 0xFFFFFF),
            ("subtle", \.subtle, 0x0B0B0B, 0xF5F5F7),
            ("elevated", \.elevated, 0x111111, 0xFFFFFF),
            ("hover", \.hover, 0x191919, 0xF0F0F2),
            ("active", \.active, 0x222222, 0xE8E8EB),
            ("pressed", \.pressed, 0x2C2C2C, 0xDCDCE0),
            ("text", \.text, 0xFAFAFA, 0x0A0A0A),
            ("text secondary", \.textSecondary, 0xA8A8A8, 0x55555A),
            ("text tertiary", \.textTertiary, 0x8A8A8A, 0x66666B),
            ("icon muted", \.iconMuted, 0x666666, 0x86868B),
            ("primary", \.tint, 0xFAFAFA, 0x0A0A0A),
            ("on primary", \.onTint, 0x000000, 0xFFFFFF),
            ("link", \.link, 0x409CFF, 0x0066CC),
            // No yellow: "needs you" is the neutral hover pill with primary text.
            ("needs-you fill", \.warningSolid, 0x191919, 0xF0F0F2),
            ("on needs-you fill", \.onWarningSolid, 0xFAFAFA, 0x0A0A0A),
        ]
        for (role, key, dark, light) in rows {
            XCTAssertEqual(Palette.graphite[keyPath: key], RGB(hex: dark), "dark \(role)")
            XCTAssertEqual(Palette.daylight[keyPath: key], RGB(hex: light), "light \(role)")
        }
        XCTAssertEqual(Palette.graphite.hairline, RGB(hex: 0xFFFFFF, alpha: 0.07), "hairline: white 7%")
        XCTAssertEqual(Palette.graphite.hairlineStrong, RGB(hex: 0xFFFFFF, alpha: 0.14), "strong: white 14%")
        XCTAssertEqual(Palette.carbon, Palette.graphite, "Carbon is Calm dark")
        XCTAssertEqual(Palette.daylight.hairline, RGB(hex: 0x000000, alpha: 0.08), "hairline: black 8%")
        XCTAssertEqual(Palette.graphite.status(.success).fg, RGB(hex: 0x4ADE80))
        XCTAssertEqual(Palette.daylight.status(.success).fg, RGB(hex: 0x12703A))
        XCTAssertEqual(Palette.graphite.status(.danger).fg, RGB(hex: 0xF87171))
        XCTAssertEqual(Palette.daylight.status(.danger).fg, RGB(hex: 0xC81E1E))
        // The old names are the Calm roles.
        for p in [Palette.graphite, .daylight] {
            XCTAssertEqual(p.surface, p.elevated)
            XCTAssertEqual(p.surface2, p.hover)
            XCTAssertEqual(p.border, p.hairline)
            XCTAssertEqual(p.tintFill, p.tint)
            XCTAssertEqual(p.selection, p.active)
        }
    }

    /// AA in both schemes: every text role on every surface it sits on, and every fill's label.
    func testCalmPairsPassAA() {
        for (name, p) in palettes {
            let surfaces = [("bg", p.bg), ("subtle", p.subtle), ("elevated", p.elevated), ("hover", p.hover), ("active", p.active)]
            for (sname, s) in surfaces {
                XCTAssertGreaterThanOrEqual(p.textSecondary.contrast(s), 4.5, "\(name) secondary on \(sname)")
                XCTAssertGreaterThanOrEqual(p.textTertiary.contrast(s), 4.5, "\(name) tertiary on \(sname)")
            }
            XCTAssertGreaterThanOrEqual(p.text.contrast(p.pressed), 7, "\(name) text on a pressed fill")
            XCTAssertGreaterThanOrEqual(p.text.contrast(p.segmentSelected), 7, "\(name) text on the selected segment")
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.tintPressed), 4.5, "\(name) on a pressed primary")
            XCTAssertGreaterThanOrEqual(p.onWarningSolid.contrast(p.warningSolid), 4.5, "\(name) needs-you pill")
            XCTAssertGreaterThanOrEqual(p.link.contrast(p.elevated), 4.5, "\(name) link on a card")
            XCTAssertGreaterThanOrEqual(p.link.contrast(p.subtle), 4.5, "\(name) link in a grouped list")
            // The danger text of a destructive row sits on the grouped list and a secondary pill.
            XCTAssertGreaterThanOrEqual(p.status(.danger).fg.contrast(p.subtle), 4.5, "\(name) danger in a list")
            XCTAssertGreaterThanOrEqual(p.status(.danger).fg.contrast(p.hover), 4.5, "\(name) danger on a pill")
            // Non-text: the switch's off track against the list it sits on, the on knob on its track.
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.tint), 3, "\(name) knob on the switch")
            XCTAssertGreaterThanOrEqual(p.iconMuted.contrast(p.bg), 3, "\(name) inactive icon on the canvas")
        }
    }

    /// No yellow anywhere (Calm v2): "needs you" (the warning tone) is the primary text on the
    /// neutral fill, and no status ink is a yellow.
    func testNoYellow() {
        for (name, p) in palettes {
            XCTAssertEqual(p.status(.warning).fg, p.text, "\(name) needs-you ink is the primary text")
            XCTAssertEqual(p.status(.warning).bg, p.hover, "\(name) needs-you fill is hover")
            XCTAssertEqual(p.status(.warning).border, p.hairlineStrong, "\(name) needs-you edge")
            for tone in StatusTone.allCases {
                let c = p.status(tone).fg
                let yellow = c.r > 0.6 && c.g > 0.5 && c.b < 0.35
                XCTAssertFalse(yellow, "\(name) \(tone) is yellow")
            }
        }
    }

    /// Glass and raised surfaces are neutral: no hue in any chrome colour (r = g = b).
    func testChromeIsNeutral() {
        for (name, p) in palettes {
            let c = p.chrome
            for (role, rgb) in [("glass", c.glassTint), ("raised top", c.raisedTop), ("raised bottom", c.raisedBottom), ("sheen top", c.sheenTop), ("sheen bottom", c.sheenBottom), ("pool", c.pool), ("ill hi", c.illHi)] {
                XCTAssertEqual(rgb.r, rgb.g, accuracy: 1e-9, "\(name) \(role)")
                XCTAssertEqual(rgb.g, rgb.b, accuracy: 1e-9, "\(name) \(role)")
            }
        }
        XCTAssertEqual(Palette.carbon.chrome.raisedTop, RGB(hex: 0x171717))
        XCTAssertEqual(Palette.carbon.chrome.raisedBottom, RGB(hex: 0x101010))
        XCTAssertEqual(Palette.carbon.chrome.sheenBottom, RGB(hex: 0xDCDCDC))
        // Text on a sheen pill reads.
        for (name, p) in palettes {
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.chrome.sheenBottom), 4.5, "\(name) label on the sheen's dark end")
        }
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

    func testTextReadsOnEverySurface() {
        for (name, p) in palettes {
            for (sname, surface) in [("bg", p.bg), ("surface", p.surface), ("surface2", p.surface2)] {
                XCTAssertGreaterThanOrEqual(p.text.contrast(surface), 7, "\(name) text on \(sname)")
                XCTAssertGreaterThanOrEqual(p.textMuted.contrast(surface), 4.5, "\(name) muted on \(sname)")
            }
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.tintFill), 4.5, "\(name) button text on the accent")
            XCTAssertGreaterThanOrEqual(p.onTint.contrast(p.dangerFill), 4.5, "\(name) button text on danger")
            XCTAssertGreaterThanOrEqual(p.link.contrast(p.bg), 4.5, "\(name) link on bg")
        }
    }
}
