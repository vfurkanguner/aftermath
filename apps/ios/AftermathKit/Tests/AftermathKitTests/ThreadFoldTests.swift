import XCTest
@testable import AftermathKit

/// The fold over a recorded `SubscribeThread` stream (iPhone spec §7.4, §10): the same results as
/// the web's `foldEvents` on the same events.
final class ThreadFoldTests: XCTestCase {
    func fold(_ batches: [[ThreadEvent]]) -> ThreadView {
        var view = ThreadView()
        for b in batches { view.fold(b) }
        return view
    }

    func testRecordedStreamFolds() throws {
        let view = fold(try recordedBatches())
        XCTAssertEqual(view.lastSeq, 30)
        XCTAssertEqual(view.sessionId, "s-abc")
        XCTAssertEqual(view.turns.map(\.turnId), ["u1", "u2", "u3"])

        let t1 = view.turns[0]
        XCTAssertEqual(t1.userText, "Fix the login test")
        XCTAssertEqual(t1.userActor?.name, "Ada")
        XCTAssertEqual(t1.userAttachments.map(\.name), ["shot.png"])
        XCTAssertEqual(t1.state, .completed)
        XCTAssertEqual(t1.parts.count, 9)
        XCTAssertEqual(t1.parts[0], .reasoning(partId: "r1", text: "Looking at the test.", parent: nil))
        XCTAssertEqual(t1.parts[1], .text(partId: "p1", text: "I'll run the tests.", parent: nil))
        XCTAssertEqual(t1.parts[2].tool?.output, "1 failing")
        XCTAssertEqual(t1.parts[2].tool?.isError, true)
        XCTAssertEqual(t1.parts[4].tool?.name, "Agent")
        XCTAssertEqual(t1.parts[4].tool?.output, "The token check is inverted.")
        XCTAssertEqual(t1.parts[5], .text(partId: "sp1", text: "Reading auth.ts", parent: "ag1"))
        XCTAssertEqual(t1.parts[6].tool?.parent, "ag1")
        guard case let .approval(a) = t1.parts[7] else { return XCTFail("approval") }
        XCTAssertEqual(a.requestId, "req1")
        XCTAssertEqual(a.allowAlways, .folder)
        XCTAssertEqual(a.folder, "/src")
        XCTAssertEqual(a.decision, "approve")
        XCTAssertEqual(a.decidedBy?.name, "Ada")
        XCTAssertEqual(t1.parts[8], .text(partId: "p2", text: "Fixed: **the check** was inverted.", parent: nil))
        XCTAssertEqual(t1.assistantText, "I'll run the tests.\n\nFixed: **the check** was inverted.")
        // Usage: tokens add up; the second event has no detail, so the cache split and the cost are partial.
        let u = try XCTUnwrap(t1.usage)
        XCTAssertEqual(u.inputTokens, 120)
        XCTAssertEqual(u.outputTokens, 55)
        XCTAssertNil(u.cacheReadTokens)
        XCTAssertEqual(u.costUsd, 0.01)
        XCTAssertTrue(u.costPartial)
        XCTAssertEqual(u.models, ["claude-opus-5-5", "claude-haiku-5-5"])

        let t2 = view.turns[1]
        XCTAssertEqual(t2.state, .interrupted)
        XCTAssertEqual(t2.interruptedBy, "user")
        XCTAssertEqual(t2.interruptActor?.name, "Ada")
        XCTAssertEqual(t2.parts[0], .notice(seq: 25, text: "Context compacted"))
        XCTAssertEqual(t2.parts[1].tool?.app?.resourceUri, "ui://show")

        let t3 = view.turns[2]
        XCTAssertEqual(t3.state, .failed)
        XCTAssertEqual(t3.error, "Rate limited")
        XCTAssertEqual(t3.failureReason, "account-limit")
        XCTAssertEqual(t3.failureAccountId, "acc-1")
    }

    func testTheUnknownEventIsSkippedButCounted() throws {
        let all = try recordedBatches().flatMap { $0 }
        let unknown = try XCTUnwrap(all.first { $0.seq == 18 })
        XCTAssertEqual(unknown.body, .unknown("some-future-event"))
        var view = ThreadView()
        view.fold(Array(all.prefix { $0.seq <= 18 }))
        XCTAssertEqual(view.lastSeq, 18)
        XCTAssertEqual(view.turns.count, 1)
    }

    func testReplaysAreIdempotentAndBatchingDoesNotMatter() throws {
        let batches = try recordedBatches()
        let whole = fold(batches)
        // Every event one by one, then the whole stream again (a resume that over-delivers).
        var view = ThreadView()
        for e in batches.flatMap({ $0 }) { view.fold(e) }
        view.fold(batches.flatMap { $0 })
        XCTAssertEqual(view, whole)
        // A resume from the middle: only the rest applies.
        var half = fold(Array(batches.prefix(3)))
        half.fold(batches.flatMap { $0 }.filter { $0.seq > half.lastSeq })
        XCTAssertEqual(half, whole)
    }

    func testRunningTurnActivity() {
        var view = ThreadView()
        view.fold([ThreadEvent(seq: 1, turnId: "u", body: .userMessage(text: "hi", attachments: []))])
        XCTAssertEqual(view.turns[0].activity, "Thinking…")
        view.fold(ThreadEvent(seq: 2, turnId: "u", body: .textDelta(partId: "p", text: "Hel", parent: nil)))
        XCTAssertEqual(view.turns[0].activity, "Writing…")
        view.fold(ThreadEvent(seq: 3, turnId: "u", body: .toolCall(toolCallId: "c", name: "Read", input: .null, parent: nil)))
        XCTAssertEqual(view.turns[0].activity, "Running a tool…")
        view.fold(ThreadEvent(seq: 4, turnId: "u", body: .approvalRequest(requestId: "q", toolCallId: "c2", toolName: "AskUserQuestion", input: .null, reason: "ask-mode", path: nil, allowAlways: .no, folder: nil, app: false)))
        XCTAssertEqual(view.turns[0].activity, "Waiting for your answer")
        view.fold(ThreadEvent(seq: 5, turnId: "u", body: .turnCompleted))
        XCTAssertNil(view.turns[0].activity)
        XCTAssertEqual(view.turns[0].pendingApprovals, [])
    }

    func testSegmentsNestSubagentsAndGroupCommands() throws {
        let t1 = fold(try recordedBatches()).turns[0]
        let segments = segmentParts(t1.parts)
        // reasoning, text, [Bash, Bash] → commands, Agent → subagent (text + Read), approval, text
        XCTAssertEqual(segments.count, 6)
        guard case let .commands(cmds, first) = segments[2] else { return XCTFail("commands") }
        XCTAssertEqual(cmds.map(\.toolCallId), ["b1", "b2"])
        XCTAssertEqual(first, 2)
        guard case let .subagent(call, index, children, steps) = segments[3] else { return XCTFail("subagent") }
        XCTAssertEqual(call.toolCallId, "ag1")
        XCTAssertEqual(index, 4)
        XCTAssertEqual(steps, 1)
        XCTAssertEqual(children.map(\.id), [5, 6])
        XCTAssertEqual(segments.map(\.id), [0, 1, 2, 4, 7, 8])
    }

    func testAPartWhoseSubagentComesLaterStaysAtTheTop() {
        let parts: [PartView] = [
            .text(partId: "x", text: "early", parent: "ag"),
            .tool(ToolPart(toolCallId: "ag", name: "Task", input: .null, output: nil, isError: false, parent: "ag", app: nil)),
            .tool(ToolPart(toolCallId: "b", name: "Bash", input: .null, output: nil, isError: false, parent: "ag", app: nil)),
        ]
        let segments = segmentParts(parts)
        XCTAssertEqual(segments.map(\.id), [0, 1])
        // The self-parented call is drawn at the top, its later step under it; a lone Bash is not grouped.
        guard case let .subagent(_, _, children, steps) = segments[1] else { return XCTFail("subagent") }
        XCTAssertEqual(children.map(\.id), [2])
        XCTAssertEqual(steps, 1)
    }
}
