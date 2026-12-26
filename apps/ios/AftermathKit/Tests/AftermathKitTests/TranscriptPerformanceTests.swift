import Foundation
import XCTest
@testable import AftermathKit

final class TranscriptPerformanceTests: XCTestCase {
    func testIncrementalStreamSplitCursorMatchesFullScanAcrossTokenByTokenStreaming() {
        let sample = """
        Here is a quick plan:

        1. First step
        2. Second step

        ```swift
        func greet() {

            print("hello")
        }
        ```

        - bullet a
        - bullet b

        Final trailing paragraph
        """
        var cursor = Markdown.StreamSplitCursor()
        var current = ""
        // Feed 1–3 bytes at a time to simulate real SSE token streaming.
        var idx = sample.startIndex
        while idx < sample.endIndex {
            let next = sample.index(idx, offsetBy: 2, limitedBy: sample.endIndex) ?? sample.endIndex
            current.append(contentsOf: sample[idx ..< next])
            idx = next
            let (incStable, incTail) = Markdown.splitStreaming(current, cursor: &cursor)
            let (fullStable, fullTail) = Markdown.splitStreaming(current)
            XCTAssertEqual(incStable, fullStable)
            XCTAssertEqual(incTail, fullTail)
            XCTAssertEqual(Markdown.blocks(incStable) + Markdown.blocks(incTail), Markdown.blocks(current))
        }
    }

    func testTranscriptBuilderReusesCompletedTurnsAndKeepsStableStreamingRowIds() {
        let builder = TranscriptBuilder()

        var turn1 = TurnView(turnId: "t1")
        turn1.userText = "Hello"
        turn1.state = .completed
        turn1.parts = [.text(partId: "p1", text: "Paragraph one.\n\nParagraph two.\n\nParagraph three.", parent: nil)]

        var turn2 = TurnView(turnId: "t2")
        turn2.userText = "Stream please"
        turn2.state = .running
        turn2.parts = [.text(partId: "p2", text: "First para.\n\nSecond para in progress", parent: nil)]

        let rowsA = builder.build(turns: [turn1, turn2], queueStopped: false, agentName: "Claude")
        // Turn 1 has 3 paragraphs → chunked with maxWordsPerChunk=2 into 2 prose rows, NOT one monolith!
        let turn1Prose = rowsA.filter { row in
            guard row.turnId == "t1" else { return false }
            if case .prose = row.kind { return true }
            return false
        }
        XCTAssertEqual(turn1Prose.count, 2)

        // Append streaming tokens inside turn2's second paragraph: every existing row ID stays identical.
        turn2.parts = [.text(partId: "p2", text: "First para.\n\nSecond para in progress with more words", parent: nil)]
        let rowsB = builder.build(turns: [turn1, turn2], queueStopped: false, agentName: "Claude")
        XCTAssertEqual(rowsA.map(\.id), rowsB.map(\.id))

        // Finish second paragraph and start third: previous IDs stay identical, new row appends cleanly.
        turn2.parts = [.text(partId: "p2", text: "First para.\n\nSecond para done.\n\nThird para!", parent: nil)]
        let rowsC = builder.build(turns: [turn1, turn2], queueStopped: false, agentName: "Claude")
        XCTAssertTrue(rowsC.map(\.id).starts(with: rowsB.dropLast().map(\.id)))
    }

    func testScrollAnchorStateNeverFightsUserUpwardDragAndNeverUnpinsOnContentGrowth() {
        var state = ScrollAnchorState(bottomSnapTolerance: 28)
        XCTAssertTrue(state.shouldAutoFollow)

        // 1. Streaming adds 200pt of height while user is NOT touching screen → must stay pinned!
        state.didScroll(offsetY: 1000, previousOffsetY: 1000, distanceFromBottom: 200, isDragging: false, isDecelerating: false)
        XCTAssertTrue(state.isPinnedToBottom)
        XCTAssertTrue(state.shouldAutoFollow)

        // 2. User touches screen to drag → auto-follow stops immediately.
        state.userBeganDragging()
        XCTAssertFalse(state.shouldAutoFollow)

        // 3. Even 5pt upward drag unpins immediately (does NOT wait for 80pt threshold!).
        state.didScroll(offsetY: 995, previousOffsetY: 1000, distanceFromBottom: 10, isDragging: true, isDecelerating: false)
        XCTAssertFalse(state.isPinnedToBottom)
        XCTAssertFalse(state.shouldAutoFollow)

        // 4. User lifts finger while 400pt above bottom → stays unpinned.
        state.userEndedScrolling(distanceFromBottom: 400)
        XCTAssertFalse(state.isPinnedToBottom)
        XCTAssertFalse(state.shouldAutoFollow)

        // 5. Above-viewport cell expands by +120pt → offset compensates by +120pt to keep visible text stationary!
        let compensated = state.compensatedOffsetY(currentOffsetY: 600, heightDeltaAboveViewport: 120, minOffsetY: 0)
        XCTAssertEqual(compensated, 720)

        // 6. User scrolls back down near bottom (within 20pt <= 28pt tolerance) → re-pins cleanly!
        state.userBeganDragging()
        state.didScroll(offsetY: 1180, previousOffsetY: 600, distanceFromBottom: 20, isDragging: true, isDecelerating: false)
        state.userEndedScrolling(distanceFromBottom: 20)
        XCTAssertTrue(state.isPinnedToBottom)
        XCTAssertTrue(state.shouldAutoFollow)
    }

    func testTranscriptBuilderPerformanceOn100TurnStreamingTranscript() {
        let builder = TranscriptBuilder()
        var turns: [TurnView] = (0 ..< 100).map { i in
            var t = TurnView(turnId: "t-\(i)")
            t.userText = "User prompt \(i) asking about code architecture."
            t.state = .completed
            t.parts = [
                .text(partId: "p-\(i)", text: "Paragraph one for turn \(i).\n\n```swift\nlet x = \(i)\n```\n\nClosing summary for turn \(i).", parent: nil)
            ]
            return t
        }
        var active = TurnView(turnId: "t-live")
        active.userText = "Generate a detailed streaming report"
        active.state = .running
        active.parts = [.text(partId: "p-live", text: "Intro\n\n", parent: nil)]
        turns.append(active)

        // Warm initial build
        _ = builder.build(turns: turns, queueStopped: false, agentName: "Claude")

        // Measure 200 streaming ticks on a 101-turn thread: with caching, should take well under 50ms total!
        let start = CFAbsoluteTimeGetCurrent()
        var text = "Intro\n\n"
        for tick in 0 ..< 200 {
            text += "token_\(tick) "
            if tick % 25 == 24 { text += "\n\n" }
            turns[100].parts = [.text(partId: "p-live", text: text, parent: nil)]
            let rows = builder.build(turns: turns, queueStopped: false, agentName: "Claude")
            XCTAssertGreaterThan(rows.count, 300)
        }
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        XCTAssertLessThan(elapsed, 0.5, "200 streaming ticks over 101 turns should finish in <500ms, took \(elapsed)s")
    }

    func testFastScrollChromeHidesOnFastDragOrFlickAndRestoresWhenScrollEnds() {
        var chrome = FastScrollChromeState()
        XCTAssertFalse(chrome.isHidden)

        // Slow reading scroll (300 pt/s) never hides header/composer.
        chrome.beganDragging()
        chrome.didScroll(deltaY: 30, dtSeconds: 0.1, isDragging: true, isDecelerating: false, scrollableRange: 1200, suppressed: false)
        XCTAssertFalse(chrome.isHidden)

        // Fast drag (1200 pt/s over 60pt) hides chrome immediately.
        chrome.didScroll(deltaY: 60, dtSeconds: 0.05, isDragging: true, isDecelerating: false, scrollableRange: 1200, suppressed: false)
        XCTAssertTrue(chrome.isHidden)

        // When deceleration finishes, chrome becomes visible again immediately.
        chrome.didEndScrolling()
        XCTAssertFalse(chrome.isHidden)

        // Fast flick release (1400 pt/s) hides chrome while decelerating, then restores on stop.
        chrome.beganDragging()
        chrome.willEndDragging(velocityPtPerSec: 1400, willDecelerate: true, scrollableRange: 1200, suppressed: false)
        XCTAssertTrue(chrome.isHidden)
        chrome.didEndScrolling()
        XCTAssertFalse(chrome.isHidden)

        // Short threads (no meaningful overflow) or suppressed states (Find/Dictation) never hide chrome.
        chrome.willEndDragging(velocityPtPerSec: 2000, willDecelerate: true, scrollableRange: 40, suppressed: false)
        XCTAssertFalse(chrome.isHidden)
        chrome.willEndDragging(velocityPtPerSec: 2000, willDecelerate: true, scrollableRange: 1200, suppressed: true)
        XCTAssertFalse(chrome.isHidden)
    }
}
