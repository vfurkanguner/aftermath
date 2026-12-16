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
        XCTAssertEqual([Theme.Size.tabBar, Theme.Size.tabBarSideInset, Theme.Size.tabBarBottomInset], [52, 40, 28], "the floating tab bar: height, side and bottom insets")
        XCTAssertEqual([Theme.Motion.fast, Theme.Motion.base, Theme.Motion.slow], [0.12, 0.18, 0.24])
        XCTAssertLessThanOrEqual(Theme.Motion.splash, 1.2, "the splash lasts at most 1.2 s")
    }

    func testIconSizesAreTheTokens() {
        XCTAssertEqual(IconSize.allCases.map(\.rawValue), [16, 20, 24, 48])
    }

    func testReduceMotionTurnsAnimationOff() {
        XCTAssertNil(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: true))
        XCTAssertNotNil(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: false))
    }

    /// The Calm token table (spec 2026-12-16-ios-calm-redesign), dark then light.
    func testColoursAreTheCalmTokens() {
        let rows: [(String, KeyPath<Palette, RGB>, UInt32, UInt32)] = [
            ("canvas", \.bg, 0x0A0A0A, 0xFFFFFF),
            ("subtle", \.subtle, 0x141414, 0xF5F5F7),
            ("elevated", \.elevated, 0x1C1C1E, 0xFFFFFF),
            ("hover", \.hover, 0x232325, 0xF0F0F2),
            ("active", \.active, 0x2C2C2E, 0xE8E8EB),
            ("pressed", \.pressed, 0x3A3A3C, 0xDCDCE0),
            ("text", \.text, 0xF5F5F7, 0x0A0A0A),
            ("text secondary", \.textSecondary, 0xAEAEB2, 0x55555A),
            ("text tertiary", \.textTertiary, 0x98989D, 0x66666B),
            ("icon muted", \.iconMuted, 0x6E6E73, 0x86868B),
            ("primary", \.tint, 0xF5F5F7, 0x0A0A0A),
            ("on primary", \.onTint, 0x0A0A0A, 0xFFFFFF),
            ("link", \.link, 0x409CFF, 0x0066CC),
            ("warning solid", \.warningSolid, 0xFACC15, 0xFFB800),
            ("on warning solid", \.onWarningSolid, 0x0A0A0A, 0x0A0A0A),
        ]
        for (role, key, dark, light) in rows {
            XCTAssertEqual(Palette.graphite[keyPath: key], RGB(hex: dark), "dark \(role)")
            XCTAssertEqual(Palette.daylight[keyPath: key], RGB(hex: light), "light \(role)")
        }
        XCTAssertEqual(Palette.graphite.hairline, RGB(hex: 0xFFFFFF, alpha: 0.08), "hairline: white 8%")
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
