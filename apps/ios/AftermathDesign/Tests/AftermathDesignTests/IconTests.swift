@testable import AftermathDesign
import Foundation
import PhosphorSwift
import XCTest

/// Every semantic icon draws, in every weight the app uses, and the names shared with the desktop
/// draw the same glyph there (`apps/web/src/components/ui/icon.tsx`).
final class IconTests: XCTestCase {
    /// The repo's root, from this file's path (`apps/ios/AftermathDesign/Tests/AftermathDesignTests`).
    static let repo = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    func testEverySemanticNameResolvesToAnImageInEachWeight() throws {
        let catalog = try phosphorCatalog()
        for name in IconName.allCases {
            for weight in IconWeight.allCases {
                let asset = assetName(name.glyph, weight)
                XCTAssertTrue(catalog.contains(asset), "\(name) (\(weight)) draws \(asset), which Phosphor 2.1.0 has")
            }
        }
    }

    func testSharedNamesDrawTheDesktopsGlyph() throws {
        let source = try String(contentsOf: Self.repo.appendingPathComponent("apps/web/src/components/ui/icon.tsx"), encoding: .utf8)
        let block = try XCTUnwrap(source.range(of: "export const GLYPHS").map { source[$0.upperBound...] })
        let end = try XCTUnwrap(block.range(of: "};"))
        var desktop: [String: String] = [:]
        let entry = try NSRegularExpression(pattern: #"^\s*(\w+):\s*(\w+)Icon,"#, options: .anchorsMatchLines)
        let text = String(block[..<end.lowerBound])
        for m in entry.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            desktop[String(text[Range(m.range(at: 1), in: text)!])] = String(text[Range(m.range(at: 2), in: text)!])
        }
        XCTAssertGreaterThan(desktop.count, 100, "read the desktop's GLYPHS")
        var shared = 0
        for name in IconName.allCases {
            // The phone's own drawings, from its canvas.
            if name == .auto || name == .filter { continue }
            guard let glyph = desktop[name.rawValue] else { continue }
            shared += 1
            XCTAssertEqual(name.glyph.rawValue, kebab(glyph), "\(name) draws \(glyph) on the desktop")
        }
        XCTAssertGreaterThan(shared, 50, "most of the phone's names are the desktop's")
    }

    // MARK: helpers

    private func assetName(_ glyph: Ph, _ weight: IconWeight) -> String {
        weight == .regular ? glyph.rawValue : "\(glyph.rawValue)-\(weight.phosphor.rawValue)"
    }

    /// `GitBranch` → `git-branch`, as Phosphor names its assets.
    private func kebab(_ pascal: String) -> String {
        var out = ""
        for (i, ch) in pascal.enumerated() {
            if ch.isUppercase, i > 0 { out.append("-") }
            out.append(ch.lowercased())
        }
        return out
    }

    /// The image names in Phosphor's resource bundle: its asset catalog as built (`swift build`
    /// copies the `.xcassets` folder; Xcode compiles it to `Assets.car`, read by name).
    private func phosphorCatalog() throws -> Set<String> {
        let dirs = Set((Bundle.allBundles + Bundle.allFrameworks).map { $0.bundleURL.deletingLastPathComponent() })
        for dir in dirs {
            let items = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
            guard let bundle = items.first(where: { $0.lastPathComponent.hasPrefix("PhosphorSwift_PhosphorSwift") }) else { continue }
            guard let walker = FileManager.default.enumerator(at: bundle, includingPropertiesForKeys: nil) else { continue }
            var names = Set<String>()
            for case let url as URL in walker where url.pathExtension == "imageset" {
                names.insert(url.deletingPathExtension().lastPathComponent)
            }
            if !names.isEmpty { return names }
            if let b = Bundle(url: bundle) {
                // A compiled catalog: ask for each name.
                return Set(IconName.allCases.flatMap { n in IconWeight.allCases.map { assetName(n.glyph, $0) } }
                    .filter { b.image(forResource: $0) != nil })
            }
        }
        XCTFail("Phosphor's resource bundle is not next to the test bundle")
        return []
    }
}
