import XCTest
@testable import AftermathKit

/// AFT-539: the `suggestion` event (AFT-530) is decoded, folded onto its turn, and offered by
/// `composerSuggestion` under the web's rules (`apps/web/src/chat/suggestion.ts`).
final class SuggestionTests: XCTestCase {
    func decode(_ json: String) throws -> ThreadEvent {
        try JSONDecoder().decode(ThreadEvent.self, from: Data(json.utf8))
    }

    func ev(_ seq: Int, _ turn: String, _ body: EventBody) -> ThreadEvent {
        ThreadEvent(seq: seq, turnId: turn, body: body)
    }

    /// One completed turn with a suggestion stored under it.
    var completedWithSuggestion: [ThreadEvent] {
        [
            ev(1, "u1", .userMessage(text: "Fix the test", attachments: [])),
            ev(2, "u1", .textDelta(partId: "p1", text: "Fixed.", parent: nil)),
            ev(3, "u1", .turnCompleted),
            ev(4, "u1", .suggestion(text: "Run the whole suite")),
        ]
    }

    func view(_ events: [ThreadEvent]) -> ThreadView {
        var v = ThreadView()
        v.fold(events)
        return v
    }

    func testDecodesSuggestion() throws {
        let e = try decode(#"{"threadId":"t","seq":4,"turnId":"u1","body":{"type":"suggestion","text":"Run the whole suite"}}"#)
        XCTAssertEqual(e.body, .suggestion(text: "Run the whole suite"))
        let bad = try decode(#"{"threadId":"t","seq":5,"turnId":"u1","body":{"type":"suggestion"}}"#)
        XCTAssertEqual(bad.body, .unknown("suggestion"))
    }

    func testFoldsOntoItsTurnAndIsNoPart() {
        let v = view(completedWithSuggestion)
        XCTAssertEqual(v.turns.count, 1)
        XCTAssertEqual(v.turns[0].suggestion, "Run the whole suite")
        XCTAssertEqual(v.turns[0].parts.count, 1)
        XCTAssertEqual(v.lastSeq, 4)
    }

    func testShownAfterACompletedTurn() {
        XCTAssertEqual(view(completedWithSuggestion).composerSuggestion(enabled: true, running: false), "Run the whole suite")
    }

    func testSkippedWhenTheSettingIsOff() {
        XCTAssertNil(view(completedWithSuggestion).composerSuggestion(enabled: false, running: false))
    }

    func testSkippedWhileATurnRuns() {
        XCTAssertNil(view(completedWithSuggestion).composerSuggestion(enabled: true, running: true))
        // A newer turn started: the old turn's suggestion is no longer the last word.
        let next = view(completedWithSuggestion + [ev(5, "u2", .userMessage(text: "Go on", attachments: []))])
        XCTAssertNil(next.composerSuggestion(enabled: true, running: false))
    }

    func testSkippedWhenTheLastTurnDidNotComplete() {
        let failed = view([
            ev(1, "u1", .userMessage(text: "Hi", attachments: [])),
            ev(2, "u1", .turnFailed(message: "boom", reason: nil, accountId: nil)),
            ev(3, "u1", .suggestion(text: "Try again")),
        ])
        XCTAssertNil(failed.composerSuggestion(enabled: true, running: false))
    }

    func testSkippedWithoutASuggestionOrATurn() {
        XCTAssertNil(view(Array(completedWithSuggestion.prefix(3))).composerSuggestion(enabled: true, running: false))
        XCTAssertNil(ThreadView().composerSuggestion(enabled: true, running: false))
    }

    func testSkippedWhileAnApprovalIsOpen() {
        // An MCP app's ask stays open after its turn ended.
        let ask = ev(3, "u1", .approvalRequest(requestId: "r1", toolCallId: nil, toolName: "AskUserQuestion", input: .null, reason: "ask-mode", path: nil, allowAlways: .no, folder: nil, app: true))
        var events = completedWithSuggestion
        events.insert(ask, at: 2)
        events = events.enumerated().map { i, e in ev(i + 1, e.turnId, e.body) }
        XCTAssertNil(view(events).composerSuggestion(enabled: true, running: false))
        let answered = events + [ev(events.count + 1, "u1", .approvalResolved(requestId: "r1", decision: "approve", answers: nil, mode: nil, feedback: nil))]
        XCTAssertEqual(view(answered).composerSuggestion(enabled: true, running: false), "Run the whole suite")
    }

    func testChatPrefsDecodeTolerantly() throws {
        func prefs(_ json: String) throws -> ChatPrefs { try JSONDecoder().decode(ChatPrefs.self, from: Data(json.utf8)) }
        XCTAssertEqual(try prefs(#"{"chat":{"suggestNext":false},"notify":{}}"#).suggestNext, false)
        XCTAssertEqual(try prefs(#"{"chat":{"suggestNext":true}}"#).suggestNext, true)
        XCTAssertEqual(try prefs(#"{"notify":{}}"#).suggestNext, true)
        XCTAssertEqual(try prefs(#"{"chat":{"suggestNext":"odd"}}"#).suggestNext, true)
    }
}
