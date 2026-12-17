@testable import AftermathDesign
import SwiftUI
import XCTest

/// UI 9: the iPhone's illustrations are the desktop's drawings — the same path data, the same
/// theme colours — and the palette's hues are the CSS's.
final class IllustrationTests: XCTestCase {
    private func close(_ a: CGFloat, _ b: CGFloat, _ accuracy: CGFloat = 0.01, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(a, b, accuracy: accuracy, file: file, line: line)
    }

    func testTokenizerSplitsSignsAndCommands() {
        XCTAssertEqual(SVGPath.tokenize("h-36 l-10 9 v-9"), [
            .command("h"), .number(-36), .command("l"), .number(-10), .number(9), .command("v"), .number(-9),
        ])
        XCTAssertEqual(SVGPath.tokenize("M8.5-7.25"), [.command("M"), .number(8.5), .number(-7.25)])
    }

    func testHalfDiscArcFollowsTheSweep() {
        // The welcome sun: a half disc above the horizon, from (54, 72) to (106, 72), radius 26.
        let box = SVGPath.parse("M54 72 A26 26 0 0 1 106 72 Z").boundingRect
        close(box.minX, 54)
        close(box.maxX, 106)
        close(box.minY, 46)
        close(box.maxY, 72)
        // The other sweep goes below.
        let below = SVGPath.parse("M54 72 A26 26 0 0 0 106 72 Z").boundingRect
        close(below.maxY, 98)
        close(below.minY, 72)
    }

    func testEllipticalRelativeArc() {
        // The sign-in portrait's shoulders: half an ellipse 17 wide, 7 high, above y = 66.
        let box = SVGPath.parse("M51.5 66 a8.5 7 0 0 1 17 0").boundingRect
        close(box.minX, 51.5)
        close(box.maxX, 68.5)
        close(box.minY, 59)
        close(box.maxY, 66)
    }

    func testRelativeLinesAndClose() {
        let box = SVGPath.parse("M10 10 h20 v10 l-20 0 Z").boundingRect
        XCTAssertEqual(box, CGRect(x: 10, y: 10, width: 20, height: 10))
    }

    func testEveryDrawingStaysOnItsCanvas() {
        let canvas = CGRect(x: 0, y: 0, width: IlloGeometry.width, height: IlloGeometry.height)
        for name in Illustration.Name.allCases {
            for shape in Illustration.drawing(name).shapes {
                let box = shape.path.boundingRect
                XCTAssertFalse(box.isEmpty && box.width == 0 && box.height == 0, "\(name): an empty shape")
                XCTAssertTrue(canvas.insetBy(dx: -1, dy: -1).contains(box), "\(name): \(box) leaves the canvas")
            }
        }
    }

    func testDrawingsUseOnlyThemeColours() {
        for palette in [Palette.graphite, .daylight] {
            let allowed = Hue.allCases.flatMap { [palette.hue($0).fg, palette.hue($0).bg] } + [palette.illoLine, palette.illoPaper, palette.illoShade]
            for name in Illustration.Name.allCases {
                let colours = Illustration.colors(name, palette: palette)
                XCTAssertGreaterThan(colours.count, 3, "\(name)")
                for c in colours { XCTAssertTrue(allowed.contains(c), "\(name): \(c) is not a theme colour") }
                // The backdrop is the hue's tint, as on the desktop.
                XCTAssertEqual(colours.first, palette.hue(Illustration.defaultHue(name)).bg, "\(name)")
            }
        }
    }

    func testDefaultHuesMatchTheDesktop() {
        let expected: [Illustration.Name: Hue] = [
            .welcome: .amber, .signIn: .blue, .phonePairing: .teal, .machines: .violet,
            .emptyChats: .pink, .noResults: .blue, .error: .red, .allDone: .green,
        ]
        for (name, hue) in expected { XCTAssertEqual(Illustration.defaultHue(name), hue, "\(name)") }
    }

    func testHuesAreTheCSSInksAndReadOnTheirTint() {
        // Calm's category accents (Design System §3.6), by hue.
        XCTAssertEqual(Palette.graphite.hue(.violet).fg, RGB(hex: 0xC4B0FF))
        XCTAssertEqual(Palette.daylight.hue(.teal).fg, RGB(hex: 0x0F6E66))
        // Green and red are the success and danger inks; running is monochrome (Calm: a neutral
        // pill with a dot), no longer the violet.
        XCTAssertEqual(Palette.graphite.hue(.green).fg, Palette.graphite.status(.success).fg)
        XCTAssertEqual(Palette.daylight.hue(.red).fg, Palette.daylight.status(.danger).fg)
        XCTAssertEqual(Palette.daylight.status(.running).fg, Palette.daylight.textSecondary)
        for palette in [Palette.graphite, .daylight] {
            let inks = Set(Hue.allCases.map { "\(palette.hue($0).fg)" })
            XCTAssertEqual(inks.count, Hue.allCases.count, "eight distinct inks")
            for hue in Hue.allCases {
                let c = palette.hue(hue)
                XCTAssertGreaterThanOrEqual(c.fg.contrast(c.bg), 3, "\(hue): icon ink on its tint")
                XCTAssertLessThan(c.bg.contrast(palette.surface), 1.6, "\(hue): the tint stays quiet")
            }
        }
    }
}

/// Calm v2's monochrome empty-state drawings (`ill.py`): on their 240 × 180 canvas, in the
/// palette's greys and one bright ink only, with loops that rest under Reduce Motion.
final class CalmIllustrationTests: XCTestCase {
    func testEveryDrawingStaysOnItsCanvas() {
        let canvas = CGRect(x: 0, y: 0, width: CalmIlloGeometry.width, height: CalmIlloGeometry.height)
        for name in CalmIllustration.Name.allCases {
            let marks = CalmIllustration.marks(name)
            XCTAssertGreaterThan(marks.count, 4, "\(name)")
            for mark in marks {
                XCTAssertTrue(canvas.insetBy(dx: -1, dy: -1).contains(mark.bounds), "\(name): \(mark.bounds) leaves the canvas")
            }
        }
    }

    func testDrawingsAreMonochromeWithOneBrightInk() {
        for palette in [Palette.carbon, .daylight] {
            let c = palette.chrome
            let allowed = [c.ill0, c.ill1, c.ill2, c.ill3, c.illHi, c.illLine, c.illOnHi]
            for name in CalmIllustration.Name.allCases {
                let colours = CalmIllustration.colors(name, palette: palette)
                for rgb in colours {
                    XCTAssertTrue(allowed.contains(rgb), "\(name): \(rgb) is not an illustration grey")
                    XCTAssertEqual(rgb.r, rgb.g, accuracy: 1e-9, "\(name): no hue")
                    XCTAssertEqual(rgb.g, rgb.b, accuracy: 1e-9, "\(name): no hue")
                }
                XCTAssertTrue(colours.contains(c.illHi), "\(name) has its one bright element")
            }
        }
    }

    func testLoopsRestWithoutTime() {
        for motion: CalmIlloMotion in [.none, .float, .blink, .drift(delay: 0.6)] {
            let rest = motion.pose(at: nil)
            XCTAssertEqual(rest.dy, 0)
            XCTAssertEqual(rest.opacity, 1)
        }
        // The lifted card floats at most 4 pt.
        for t in stride(from: 0.0, through: 3.2, by: 0.1) {
            let dy = CalmIlloMotion.float.pose(at: t).dy
            XCTAssertLessThanOrEqual(dy, 0.0001)
            XCTAssertGreaterThanOrEqual(dy, -4.0001)
        }
    }
}
