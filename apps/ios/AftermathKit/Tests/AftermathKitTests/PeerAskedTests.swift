import XCTest
@testable import AftermathKit

/// Another chat's question about this one (`peer-asked`): decoded, kept apart from the turn's parts,
/// drawn as its own row.
final class PeerAskedTests: XCTestCase {
    func event(_ seq: Int, _ body: String) throws -> ThreadEvent {
        try JSONDecoder().decode(ThreadEvent.self, from: Data(#"{"threadId":"t","seq":\#(seq),"turnId":"u1","body":\#(body)}"#.utf8))
    }

    let note = #"{"type":"peer-asked","threadId":"t-from","title":"Release notes","agent":"claude","question":"Done?","answer":"Two of three.","answeredBy":"codex","incomplete":"cut"}"#

    func testDecodes() throws {
        XCTAssertEqual(
            try event(1, note).body,
            .peerAsked(PeerAsked(threadId: "t-from", title: "Release notes", agent: "claude", question: "Done?", answer: "Two of three.", answeredBy: "codex", incomplete: "cut"))
        )
        XCTAssertEqual(try event(1, #"{"type":"peer-asked","title":"x"}"#).body, .unknown("peer-asked"))
    }

    func testANoteInARunningTurnSplitsNoTextAndEndsNothing() throws {
        var view = ThreadView()
        view.fold([
            try event(1, #"{"type":"user-message","text":"Go"}"#),
            try event(2, #"{"type":"text-delta","partId":"p","text":"Half a "}"#),
            try event(3, note),
            try event(4, #"{"type":"text-delta","partId":"p","text":"sentence."}"#),
            try event(5, note),
        ])
        XCTAssertEqual(view.turns.count, 1)
        XCTAssertEqual(view.turns[0].state, .running)
        XCTAssertEqual(view.turns[0].parts, [.text(partId: "p", text: "Half a sentence.", parent: nil)])
        XCTAssertEqual(view.turns[0].asked?.map(\.seq), [3, 5])

        let rows = TranscriptBuilder().build(turns: view.turns, queueStopped: false, agentName: "Claude")
        XCTAssertEqual(rows.suffix(2).map(\.id), ["q:u1:3", "q:u1:5"])
        XCTAssertEqual(try JSONDecoder().decode(ThreadView.self, from: JSONEncoder().encode(view)), view)
    }

    func testACopySavedBeforeNotesStillReads() throws {
        var view = ThreadView()
        view.fold([try event(1, #"{"type":"user-message","text":"Go"}"#)])
        let json = String(decoding: try JSONEncoder().encode(view), as: UTF8.self)
        XCTAssertFalse(json.contains("asked"))
        XCTAssertNil(try JSONDecoder().decode(ThreadView.self, from: Data(json.utf8)).turns[0].asked)
    }
}
