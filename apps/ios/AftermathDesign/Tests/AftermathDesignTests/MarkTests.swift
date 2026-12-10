import AppKit
@testable import AftermathDesign
import SwiftUI
import XCTest

/// The splash's mark: its first frame is the launch screen (nothing drawn on `bg`), its last the
/// whole mark, and the launch colour matches `Theme.bg` in both appearances.
@MainActor
final class MarkTests: XCTestCase {
    func testFirstFrameIsEmptyAndLastFrameIsTheMark() throws {
        XCTAssertEqual(try ink(progress: 0), 0, "frame 0 draws nothing, like the launch screen")
        let half = try ink(progress: 0.5)
        let full = try ink(progress: 1)
        XCTAssertGreaterThan(half, 0)
        XCTAssertGreaterThan(full, half, "the mark fills in as it plays")
    }

    func testPhasesEaseFromZeroToOne() {
        XCTAssertEqual(AftermathMark.phase(0, 0.2, 0.6), 0)
        XCTAssertEqual(AftermathMark.phase(0.6, 0.2, 0.6), 1)
        XCTAssertEqual(AftermathMark.phase(1, 0.2, 0.6), 1)
    }

    func testLaunchBackgroundIsThemeBg() throws {
        let url = IconTests.repo.appendingPathComponent("apps/ios/App/Assets.xcassets/LaunchBackground.colorset/Contents.json")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let colors = try XCTUnwrap(json["colors"] as? [[String: Any]])
        func rgb(_ entry: [String: Any]) throws -> RGB {
            let c = try XCTUnwrap((entry["color"] as? [String: Any])?["components"] as? [String: String])
            func ch(_ k: String) throws -> Double { Double(try XCTUnwrap(UInt8(try XCTUnwrap(c[k]).dropFirst(2), radix: 16))) / 255 }
            return RGB(try ch("red"), try ch("green"), try ch("blue"))
        }
        let light = try XCTUnwrap(colors.first { $0["appearances"] == nil })
        let dark = try XCTUnwrap(colors.first { $0["appearances"] != nil })
        XCTAssertEqual(try rgb(light), Palette.daylight.bg)
        XCTAssertEqual(try rgb(dark), Palette.graphite.bg)
    }

    /// How many pixels the mark inks at `progress` (rendered white on transparent). Also leaves a
    /// PNG of each frame in the temporary folder, to look at.
    private func ink(progress: Double) throws -> Int {
        let renderer = ImageRenderer(content: AftermathMark(progress: progress, color: .white).frame(width: 132, height: 132))
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let rep = NSBitmapImageRep(cgImage: image)
        let shown = ImageRenderer(content: AftermathMark(progress: progress, color: .white).frame(width: 132, height: 132).background(Color.black))
        if let shot = shown.cgImage {
            try? NSBitmapImageRep(cgImage: shot).representation(using: .png, properties: [:])?
                .write(to: FileManager.default.temporaryDirectory.appendingPathComponent("mark-\(progress).png"))
        }
        var count = 0
        for x in 0 ..< rep.pixelsWide {
            for y in 0 ..< rep.pixelsHigh where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.05 {
                count += 1
            }
        }
        return count
    }
}
