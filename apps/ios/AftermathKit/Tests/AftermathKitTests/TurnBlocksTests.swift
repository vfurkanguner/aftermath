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

    func testARunningTurnFoldsWorkBetweenItsWords() {
        let turn = fold([.turnStarted, tool("a"), tool("b"), .textDelta(partId: "1", text: "Found it.", parent: nil), tool("c")])
        XCTAssertEqual(shape(turn), ["steps 2", "Found it.", "steps 1"])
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
        XCTAssertEqual(shape(fold([tool("a"), ask])), ["steps 1", "approval"])
        XCTAssertEqual(shape(fold([tool("a"), ask, .approvalResolved(requestId: "r", decision: "approve", answers: nil, mode: nil, feedback: nil)])), ["steps 2"])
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
