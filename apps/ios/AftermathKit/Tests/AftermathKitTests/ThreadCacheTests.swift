import XCTest
@testable import AftermathKit

final class ThreadCacheTests: XCTestCase {
    var root: URL!

    override func setUp() { root = FileManager.default.temporaryDirectory.appending(path: "thread-cache-\(UUID().uuidString)") }
    override func tearDown() { try? FileManager.default.removeItem(at: root) }

    func cache(build: String = "1", limits: ThreadCache.Limits = .init()) -> ThreadCache {
        ThreadCache(root: root, build: build, limits: limits, delay: .seconds(60))
    }

    func view(_ text: String, seq: Int = 3) -> ThreadView {
        var v = ThreadView()
        v.fold([
            ThreadEvent(seq: 1, turnId: "a", body: .userMessage(text: text, attachments: [])),
            ThreadEvent(seq: 2, turnId: "a", body: .toolCall(toolCallId: "c", name: "Bash", input: .object(["command": .string("ls"), "n": .null]), parent: nil)),
            ThreadEvent(seq: seq, turnId: "a", body: .mcpApp(toolCallId: "c", server: "s", resourceUri: "ui://x")),
        ])
        return v
    }

    func workspace(_ ids: [String]) throws -> Workspace {
        let project = try JSONDecoder().decode(Project.self, from: Data(#"{"id":"p","name":"P","path":"/p","createdAt":"2026-01-01"}"#.utf8))
        return Workspace(projects: [WorkspaceProject(project: project, threads: ids.map { ThreadSummary(id: $0, projectId: "p", title: $0, status: .idle, updatedAt: "2026-01-01") })])
    }

    func testARecordedThreadComesBackAsItWas() async throws {
        var v = ThreadView()
        for batch in try recordedBatches() { v.fold(batch) }
        XCTAssertFalse(v.turns.isEmpty)
        let c = cache()
        await c.save(v, thread: "t", host: "h")
        await c.flush()
        let back = await cache().thread("t", host: "h")
        XCTAssertEqual(back?.view, v)
        let w = try workspace(["t"])
        await c.save(w, host: "h")
        await c.flush()
        let list = await cache().workspace(host: "h")
        XCTAssertEqual(list, w)
    }

    func testAThreadIsReadBeforeItsWriteLanded() async {
        let c = cache()
        await c.save(view("hi"), thread: "t", host: "h")
        let back = await c.thread("t", host: "h")
        XCTAssertEqual(back?.view.turns.first?.userText, "hi")
    }

    func testAnotherBuildAndADamagedFileReadAsNothing() async throws {
        let c = cache()
        await c.save(view("hi"), thread: "t", host: "h")
        await c.flush()
        let other = await cache(build: "2").thread("t", host: "h")
        XCTAssertNil(other)
        await c.save(view("hi"), thread: "t", host: "h")
        await c.flush()
        let file = root.appending(path: ThreadCache.name("h")).appending(path: "threads").appending(path: ThreadCache.name("t"))
        try Data("junk".utf8).write(to: file)
        let damaged = await c.thread("t", host: "h")
        XCTAssertNil(damaged)
    }

    func testThreadsTheMacNoLongerListsGo() async throws {
        let c = cache()
        for id in ["kept", "gone"] { await c.save(view(id), thread: id, host: "h") }
        await c.flush()
        await c.save(view("late"), thread: "gone-too", host: "h")
        await c.keepOnly(threadsOf: try workspace(["kept"]), host: "h")
        await c.flush()
        for (id, there) in [("kept", true), ("gone", false), ("gone-too", false)] {
            let saved = await c.thread(id, host: "h")
            XCTAssertEqual(saved != nil, there, id)
        }
    }

    func testAnUnpairedMacLeavesNothingAndNothingComesBack() async throws {
        let c = cache()
        for host in ["h", "other"] { await c.save(view("x"), thread: "t", host: host) }
        await c.save(try workspace(["t"]), host: "h")
        await c.remove(host: "h")
        await c.save(view("late"), thread: "t", host: "h")
        await c.flush()
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appending(path: ThreadCache.name("h")).path))
        let other = await c.thread("t", host: "other")
        XCTAssertNotNil(other)
        await c.allow(host: "h")
        await c.save(view("again"), thread: "t", host: "h")
        let again = await c.thread("t", host: "h")
        XCTAssertNotNil(again)
        await c.keepOnly(hosts: ["other"])
        let swept = await c.thread("t", host: "h")
        XCTAssertNil(swept)
    }

    func testTheOldestGoWhenThereAreTooMany() async throws {
        let c = cache(limits: .init(bytes: .max, threads: 2, perThread: .max))
        for id in ["1", "2", "3"] {
            await c.save(view(id), thread: id, host: "h")
            await c.flush()
            try await Task.sleep(for: .milliseconds(20))
        }
        let first = await c.thread("1", host: "h")
        let last = await c.thread("3", host: "h")
        XCTAssertNil(first)
        XCTAssertNotNil(last)
    }

    func testAResumeAfterTheSavedThreadGoesOnFromIt() async {
        let c = cache()
        await c.save(view("hi"), thread: "t", host: "h")
        var back = await c.thread("t", host: "h")!.view
        back.fold([ThreadEvent(seq: 3, turnId: "a", body: .notice(text: "replayed")), ThreadEvent(seq: 4, turnId: "a", body: .turnCompleted)])
        XCTAssertEqual(back.turns[0].state, .completed)
        XCTAssertEqual(back.turns[0].parts.count, 1)
    }

    func testEditedAwayTurnsLeave() {
        var v = ThreadView()
        for (i, id) in ["a", "b", "c"].enumerated() { v.fold(ThreadEvent(seq: i + 1, turnId: id, body: .userMessage(text: id, attachments: []))) }
        v.fold(ThreadEvent(seq: 4, turnId: "d", body: .turnsRewound(fromTurnId: "b")))
        v.fold(ThreadEvent(seq: 5, turnId: "d", body: .userMessage(text: "d", attachments: [])))
        XCTAssertEqual(v.turns.map(\.turnId), ["a", "d"])
        // A late event for a turn edited away does not bring it back.
        let kept = v.turns.map(\.turnId)
        v.fold(ThreadEvent(seq: 6, turnId: "b", body: .notice(text: "late")))
        XCTAssertEqual(v.turns.map(\.turnId), kept)
        v.fold(ThreadEvent(seq: 7, turnId: "e", body: .turnsRewound(fromTurnId: "missing")))
        XCTAssertEqual(v.turns.map(\.turnId), ["a", "d", "e"])
    }
}
