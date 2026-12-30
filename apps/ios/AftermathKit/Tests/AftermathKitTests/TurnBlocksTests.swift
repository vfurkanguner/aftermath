@testable import AftermathKit
import XCTest

final class TurnBlocksTests: XCTestCase {
    private func fold(_ bodies: [EventBody]) -> TurnView {
        var view = ThreadView()
        for (i, body) in bodies.enumerated() {
            view.fold(ThreadEvent(seq: i + 1, turnId: "u", at: "2026-12-25T10:00:\(String(format: "%02d", i))Z", body: body))
        }
        return view.turns[0]
    }

    private func tool(_ id: String) -> EventBody { .toolCall(toolCallId: id, name: "Read", input: .null, parent: nil) }

    private func shape(_ turn: TurnView) -> [String] {
        turn.blocks.map {
            switch $0 {
            case let .text(_, t): return t
            case let .steps(_, s): return "steps \(s.count)"
            case .approval: return "approval"
            case let .notice(_, t): return "notice \(t)"
            }
        }
    }

    func testARunningTurnKeepsItsWordsAndFoldsItsWorkUnderThem() {
        let turn = fold([.turnStarted, tool("a"), tool("b"), .textDelta(partId: "1", text: "Found it.", parent: nil), tool("c")])
        XCTAssertEqual(shape(turn), ["Found it.", "steps 3"])
        XCTAssertEqual(turn.worked, nil)
    }

    func testAFinishedTurnFoldsEverythingOverTheAnswer() {
        let turn = fold([.turnStarted, tool("a"), .toolResult(toolCallId: "a", output: "ok", isError: false), .textDelta(partId: "1", text: "Looking.", parent: nil), tool("b"), .textDelta(partId: "2", text: "Fixed.", parent: nil), .turnCompleted])
        XCTAssertEqual(shape(turn), ["steps 3", "Fixed."])
        XCTAssertEqual(turn.worked, 6)
        guard case let .steps(_, steps) = turn.blocks[0], let first = steps[0].tool else { return XCTFail() }
        XCTAssertEqual(first.endedAt?.timeIntervalSince(first.startedAt!), 1)
    }

    func testWordsAloneAndWorkAloneStayAsTheyAre() {
        XCTAssertEqual(shape(fold([.textDelta(partId: "1", text: "Hi.", parent: nil), .turnCompleted])), ["Hi."])
        XCTAssertEqual(shape(fold([tool("a"), .turnInterrupted(reason: "user")])), ["steps 1"])
    }

    func testOnlyAnApprovalThatStillWaitsStandsAlone() {
        let ask = EventBody.approvalRequest(requestId: "r", toolCallId: nil, toolName: "Bash", input: .null, reason: "ask-mode", path: nil, allowAlways: .no, folder: nil, app: false)
        XCTAssertEqual(shape(fold([tool("a"), ask])), ["approval", "steps 1"])
        XCTAssertEqual(shape(fold([tool("a"), ask, .approvalResolved(requestId: "r", decision: "approve", answers: nil, mode: nil, feedback: nil)])), ["steps 2"])
    }

    private func call(_ id: String, _ name: String, _ input: [String: String]) -> EventBody { .toolCall(toolCallId: id, name: name, input: .object(input.mapValues { .string($0) }), parent: nil) }
    private func result(_ id: String, _ output: String = "ok", bad: Bool = false) -> EventBody { .toolResult(toolCallId: id, output: output, isError: bad) }

    private func rows(_ turn: TurnView) -> [WorkRow] {
        for case let .steps(_, steps) in turn.blocks { return steps.rows(running: turn.state == .running) }
        return []
    }

    func testEachKindOfWorkIsOneRowAndTheNewestChecksCount() {
        var bodies: [EventBody] = [
            .turnStarted,
            call("1", "Read", ["file_path": "/a/x.ts"]), result("1"), call("2", "Bash", ["command": "./go.sh"]), result("2"), call("3", "Read", ["file_path": "/a/y.ts"]), result("3"),
            call("4", "Edit", ["file_path": "/a/x.ts", "old_string": "a\nb", "new_string": "a\nc\nd"]), result("4"),
            call("5", "Bash", ["command": "cd /a && pnpm test"]), result("5", "Tests 2 failed | 46 passed", bad: true),
        ]
        var turn = fold(bodies)
        XCTAssertEqual(rows(turn).map(\.label), ["Read 2 files", "Ran a command", "Edited x.ts", "Ran the checks"])
        XCTAssertEqual(rows(turn).map { $0.end(over: false) }, [nil, nil, WorkRow.End("−1", added: 2), WorkRow.End("2 did not pass", bad: true)])
        XCTAssertEqual(turn.now, "Fixing what the checks found")
        bodies.append(call("6", "Bash", ["command": "pnpm test", "description": "Run the cart checks"]))
        turn = fold(bodies)
        XCTAssertEqual(turn.now, "Running the cart checks")
        XCTAssertEqual(rows(turn).last?.live, true)
        bodies += [result("6", "Tests 48 passed"), .turnCompleted]
        XCTAssertEqual(rows(fold(bodies)).last.map { [$0.label, $0.end(over: true)?.text] }, ["Ran the cart checks", "48 passed"])
    }

    func testTheAgentsTasks() {
        func todo(_ text: String, _ status: String) -> JSONValue { .object(["content": .string(text), "activeForm": .string("\(text), now"), "status": .string(status)]) }
        let turn = fold([.turnStarted, .toolCall(toolCallId: "1", name: "TodoWrite", input: .object(["todos": .array([todo("One", "completed"), todo("Two", "in_progress"), todo("Three", "pending")])]), parent: nil)])
        XCTAssertEqual(turn.tasks.place, "2 of 3")
        XCTAssertEqual(turn.now, "Two, now")
        XCTAssertTrue(rows(turn).isEmpty)
    }

    func testChangesAndTheirUndo() throws {
        let raw = #"{"threadId":"t","seq":1,"turnId":"u","at":"2026-12-25T10:00:00Z","body":{"type":"turn-changes","files":[{"path":"a.ts","status":"modified","additions":3,"deletions":1}],"undo":true}}"#
        var view = ThreadView()
        view.fold(try JSONDecoder().decode(ThreadEvent.self, from: Data(raw.utf8)))
        XCTAssertEqual(view.turns[0].changes?.count, 1)
        XCTAssertFalse(view.turns[0].undone)
        view.fold(ThreadEvent(seq: 2, turnId: "u", body: .turnUndone))
        XCTAssertTrue(view.turns[0].undone)
    }

    func testDurations() {
        XCTAssertEqual([8, 72, 120, 3840].map { shortDuration($0) }, ["8s", "1m 12s", "2m", "1h 4m"])
    }
}
