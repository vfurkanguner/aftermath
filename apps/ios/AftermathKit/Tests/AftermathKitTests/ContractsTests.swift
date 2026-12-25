import XCTest
@testable import AftermathKit

/// Tolerant mirrors (spec §3): unknown fields ignored, odd items dropped alone, unknown literals neutral.
final class ContractsTests: XCTestCase {
    let workspaceJSON = #"""
    {"projects":[
      {"project":{"id":"p1","name":"aftermath","path":"/x","createdAt":"2026-01-01T00:00:00Z","newField":1},
       "threads":[
        {"id":"t1","projectId":"p1","title":"Old","agent":"claude","model":"m","permissionMode":"ask","status":"idle","accountId":"a","sandbox":"on","createdAt":"c","updatedAt":"2026-12-01T00:00:00Z"},
        {"id":"t2","projectId":"p1","title":"Needs me","status":"awaiting-approval","updatedAt":"2026-11-01T00:00:00Z","card":{"id":"c1","title":"Fix","column":"in_progress","attention":null}},
        {"id":"t3","projectId":"p1","title":"New","status":"running","updatedAt":"2026-12-05T00:00:00Z","lastSeq":40},
        {"id":"t4","projectId":"p1","title":"Hidden","status":"idle","updatedAt":"2026-12-06T00:00:00Z","hidden":true},
        {"id":"t5","projectId":"p1","title":"Future","status":"hibernating","updatedAt":"2026-10-01T00:00:00Z"},
        {"broken":true}
       ]},
      {"project":{"id":"p2","name":"empty"},"threads":[{"id":"h","projectId":"p2","title":"x","status":"idle","updatedAt":"u","hidden":true}]},
      {"nope":1}
    ]}
    """#

    func testWorkspaceDecodesTolerantly() throws {
        let ws = try JSONDecoder().decode(Workspace.self, from: Data(workspaceJSON.utf8))
        XCTAssertEqual(ws.projects.count, 2)
        XCTAssertEqual(ws.projects[0].threads.map(\.id), ["t1", "t2", "t3", "t4", "t5"])
        XCTAssertEqual(ws.projects[0].threads[4].status, .other)
        XCTAssertEqual(ws.projects[0].threads[2].lastSeq, 40)
        XCTAssertEqual(ws.projects[0].threads[1].card?.column, "in_progress")
        XCTAssertFalse(ws.projects[0].threads[0].hidden)
    }

    func testSectionsPutApprovalsFirstThenNewestAndLeaveHiddenOut() throws {
        let ws = try JSONDecoder().decode(Workspace.self, from: Data(workspaceJSON.utf8))
        let sections = ws.sections
        XCTAssertEqual(sections.map(\.project.name), ["aftermath"])
        XCTAssertEqual(sections[0].threads.map(\.id), ["t2", "t3", "t1", "t5"])
    }

    func testTheDailyThreadsProjectIsToldFromTheOthers() throws {
        let general = try JSONDecoder().decode(Project.self, from: Data(#"{"id":"g","name":"General","kind":"general"}"#.utf8))
        XCTAssertTrue(general.isGeneral)
        XCTAssertEqual(general.label, "Daily threads")
        let plain = try JSONDecoder().decode(Project.self, from: Data(#"{"id":"p","name":"General"}"#.utf8))
        XCTAssertFalse(plain.isGeneral)
        XCTAssertEqual(plain.label, "General")
    }

    func testContractCheck() {
        XCTAssertEqual(ContractCheck(contract: "1.0"), .ok)
        XCTAssertEqual(ContractCheck(contract: "1.7"), .ok)
        XCTAssertEqual(ContractCheck(contract: "2.0"), .appTooOld)
        XCTAssertEqual(ContractCheck(contract: "0.9"), .hostTooOld)
        XCTAssertEqual(ContractCheck(contract: nil), .hostTooOld)
        XCTAssertEqual(ContractCheck(contract: "junk"), .hostTooOld)
    }

    func testEventBodiesWithMissingRequiredFieldsAreUnknown() throws {
        let e = try JSONDecoder().decode(ThreadEvent.self, from: Data(#"{"threadId":"t","seq":3,"turnId":"u","body":{"type":"text-delta","text":"no part id"}}"#.utf8))
        XCTAssertEqual(e.body, .unknown("text-delta"))
        let ok = try JSONDecoder().decode(ThreadEvent.self, from: Data(#"{"threadId":"t","seq":4,"turnId":"u","body":{"type":"approval-request","requestId":"r","toolCallId":"c","toolName":"Bash","input":{"command":"ls"},"reason":"outside-cwd","path":null,"allowAlways":true}}"#.utf8))
        guard case let .approvalRequest(_, _, name, input, reason, path, allow, _, app) = ok.body else { return XCTFail("approval") }
        XCTAssertEqual(name, "Bash")
        XCTAssertEqual(input["command"], .string("ls"))
        XCTAssertEqual(reason, "outside-cwd")
        XCTAssertNil(path)
        XCTAssertEqual(allow, .yes)
        XCTAssertFalse(app)
    }
}

final class MarkdownTests: XCTestCase {
    func testBlocks() {
        let text = """
        # Title

        Some **bold** text
        over two lines.

        - one
        - two
          - nested
        - [x] done

        1. first
        2. second

        ```swift
        let x = 1

        print(x)
        ```

        > quoted
        > - item

        | a | b |
        |---|---|
        | 1 | 2 |

        ---
        Tail
        """
        XCTAssertEqual(Markdown.blocks(text), [
            .heading(level: 1, text: "Title"),
            .paragraph("Some **bold** text\nover two lines."),
            .list(ordered: false, start: 1, items: [
                ListItem(depth: 0, text: "one", checked: nil),
                ListItem(depth: 0, text: "two", checked: nil),
                ListItem(depth: 1, text: "nested", checked: nil),
                ListItem(depth: 0, text: "done", checked: true),
            ]),
            .list(ordered: true, start: 1, items: [
                ListItem(depth: 0, text: "first", checked: nil),
                ListItem(depth: 0, text: "second", checked: nil),
            ]),
            .code(language: "swift", text: "let x = 1\n\nprint(x)"),
            .quote([.paragraph("quoted"), .list(ordered: false, start: 1, items: [ListItem(depth: 0, text: "item", checked: nil)])]),
            .table("| a | b |\n|---|---|\n| 1 | 2 |"),
            .rule,
            .paragraph("Tail"),
        ])
    }

    func testOddInputNeverFails() {
        XCTAssertEqual(Markdown.blocks(""), [])
        XCTAssertEqual(Markdown.blocks("```\nunterminated"), [.code(language: nil, text: "unterminated")])
        XCTAssertEqual(Markdown.blocks("#notaheading"), [.paragraph("#notaheading")])
        XCTAssertEqual(Markdown.blocks("3) third"), [.list(ordered: true, start: 3, items: [ListItem(depth: 0, text: "third", checked: nil)])])
        XCTAssertEqual(Markdown.blocks("| not | a table"), [.paragraph("| not | a table")])
    }

    /// AFT-651: the chat's switch to another agent reads as the turn's line, as on the web.
    func testAgentSwitchedReadsAsTheSwitchLine() throws {
        let e = try JSONDecoder().decode(ThreadEvent.self, from: Data(#"{"threadId":"t","seq":5,"turnId":"u","body":{"type":"agent-switched","fromAgent":"claude","fromModel":"claude-opus-5-5","toAgent":"codex","toModel":"default","recentTurns":12,"summarizedTurns":18,"summary":"- Turn 1: ..."}}"#.utf8))
        XCTAssertEqual(e.body, .notice(text: "Switched from Claude · claude-opus-5-5 to Codex · Default · context handed over (summary + last 12 turns)"))
    }
}
