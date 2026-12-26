import XCTest
@testable import AftermathKit

/// AFT-587: the phone's "/" menu reads the same catalog as the Mac's (`ListComposerCommands`) and
/// opens, narrows and completes as the desktop composer does.
final class ComposerCommandsTests: XCTestCase {
    let catalog: [ComposerCommand] = [
        .init(name: "review", description: "Review the diff", argumentHint: "", source: "builtin"),
        .init(name: "preview", description: "", argumentHint: "", source: "project"),
        .init(name: "gh:review-pr", description: "", argumentHint: "<pr>", source: "plugin"),
        .init(name: "deploy", description: "ship and review", argumentHint: "<env>", source: "project"),
    ]

    func testDecodesTheCatalogTolerantly() throws {
        let json = #"{"commands":[{"name":"deploy","description":"Deploy","argumentHint":"<env>","source":"project","extra":1},{"name":"loop","source":"fill-in"}]}"#
        struct Catalog: Decodable { let commands: [ComposerCommand] }
        let decoded = try JSONDecoder().decode(Catalog.self, from: Data(json.utf8)).commands
        XCTAssertEqual(decoded, [
            .init(name: "deploy", description: "Deploy", argumentHint: "<env>", source: "project"),
            .init(name: "loop", description: "", argumentHint: "", source: "fill-in"),
        ])
        XCTAssertEqual(ComposerCommands.label(of: "fill-in"), "Aftermath")
    }

    func testOpensOnlyForASlashFirstUntilASpace() {
        XCTAssertEqual(ComposerCommands.query("/"), "")
        XCTAssertEqual(ComposerCommands.query("/rev"), "rev")
        XCTAssertNil(ComposerCommands.query("/review "))
        XCTAssertNil(ComposerCommands.query("hi /rev"))
        XCTAssertNil(ComposerCommands.query(""))
    }

    func testFiltersAndCompletesAsTheDesktop() {
        XCTAssertEqual(ComposerCommands.filter(catalog, query: "rev").map(\.name), ["review", "gh:review-pr", "preview", "deploy"])
        XCTAssertEqual(ComposerCommands.filter(catalog, query: "").count, 4)
        XCTAssertEqual(ComposerCommands.filter(catalog, query: "zzz"), [])
        let pdf = ComposerCommand(name: "pdf", description: "", argumentHint: "", source: "skill")
        XCTAssertEqual(ComposerCommands.filter(catalog + [pdf], query: "skills").map(\.name), ["pdf"])
        XCTAssertEqual(ComposerCommands.complete(catalog[0]), "/review ")
    }
}
