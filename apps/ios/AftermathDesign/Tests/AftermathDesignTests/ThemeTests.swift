@testable import AftermathDesign
import XCTest

/// The phone's tokens are the desktop's (design system § Tokens) and keep its contrast rules.
final class ThemeTests: XCTestCase {
    private let palettes: [(String, Palette)] = [("graphite", .graphite), ("daylight", .daylight)]

    func testSpacingRadiusAndMotionAreTheDesktopScale() {
        XCTAssertEqual(Theme.Space.all, [2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64])
        XCTAssertEqual(Theme.Radius.all, [6, 8, 10, 14])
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

    /// The CSS values, so a change on one side is seen on the other.
    func testColoursMatchStylesCss() {
        XCTAssertEqual(Palette.graphite.bg, RGB(hex: 0x0D0D0D))
        XCTAssertEqual(Palette.graphite.surface, RGB(hex: 0x1A1A1A))
        XCTAssertEqual(Palette.graphite.text, RGB(hex: 0xECECEC))
        XCTAssertEqual(Palette.graphite.tint, RGB(hex: 0x0A84FF))
        XCTAssertEqual(Palette.daylight.bg, RGB(hex: 0xFFFFFF))
        XCTAssertEqual(Palette.daylight.text, RGB(hex: 0x1D1D1F))
        XCTAssertEqual(Palette.daylight.tint, RGB(hex: 0x007AFF))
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
