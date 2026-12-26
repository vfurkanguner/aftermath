@testable import AftermathKit
import XCTest

final class ThreadListTests: XCTestCase {
    private let now = ThreadList.date("2026-12-25T12:00:00Z")!
    private let project = Project(id: "p", name: "atlas-web", path: nil, createdAt: nil, cardKey: nil)

    private func thread(_ id: String, _ status: ThreadStatus = .idle, at: String = "2026-12-25T11:00:00.000Z", hidden: Bool = false, parent: String? = nil, failed: Bool = false, triage: ThreadTriage? = nil) -> ThreadSummary {
        ThreadSummary(id: id, projectId: "p", title: id, status: status, updatedAt: at, hidden: hidden, parentThreadId: parent, lastTurnErrored: failed, triage: triage)
    }

    private func nodes(_ threads: [ThreadSummary]) -> [ThreadNode] {
        ThreadList.nodes(Workspace(projects: [WorkspaceProject(project: project, threads: threads)]))
    }

    func testThreadsSitUnderTheOneThatStartedThem() {
        let list = nodes([thread("a"), thread("b", parent: "a"), thread("c", parent: "b")])
        XCTAssertEqual(list.map(\.id), ["a"])
        XCTAssertEqual(list[0].children.map(\.id), ["b"])
        XCTAssertEqual(list[0].children[0].children.map(\.id), ["c"])
    }

    func testNoThreadIsLostWhenItsStarterIsNotListed() {
        let list = nodes([thread("hidden", hidden: true), thread("a", parent: "hidden"), thread("b", parent: "gone"), thread("x", parent: "y"), thread("y", parent: "x")])
        func all(_ n: ThreadNode) -> [String] { [n.id] + n.children.flatMap(all) }
        XCTAssertEqual(Set(list.flatMap(all)), ["a", "b", "x", "y"])
        XCTAssertEqual(list.flatMap(all).count, 4)
    }

    func testWhatNeedsYouComesFirstThenWhatRunsThenTheNewest() {
        let list = nodes([
            thread("old", at: "2026-12-24T11:00:00.000Z"), thread("new"),
            thread("runs", .running, at: "2026-12-23T11:00:00.000Z"), thread("asks", .awaitingApproval, at: "2026-12-22T11:00:00.000Z"),
        ])
        XCTAssertEqual(list.map(\.id), ["asks", "runs", "new", "old"])
    }

    func testAStartersStateIncludesTheThreadsUnderIt() {
        XCTAssertEqual(nodes([thread("a"), thread("b", .running, parent: "a")])[0].state, .working)
        XCTAssertEqual(nodes([thread("a", .running), thread("b", .awaitingApproval, parent: "a")])[0].state, .needsYou)
        XCTAssertEqual(nodes([thread("a", failed: true)])[0].state, .failed)
        XCTAssertEqual(nodes([thread("a", .running, failed: true)])[0].state, .working, "a new turn is not the last one's failure")
    }

    func testStatusGroups() {
        func group(_ t: ThreadSummary) -> ThreadStatusGroup { ThreadList.group(nodes([t])[0], at: now) }
        XCTAssertEqual(group(thread("a", .awaitingApproval)), .needsYou)
        XCTAssertEqual(group(thread("a", failed: true)), .needsYou)
        XCTAssertEqual(group(thread("a", .running)), .working)
        XCTAssertEqual(group(thread("a")), .toRead)
        XCTAssertEqual(group(thread("a", at: "2026-12-10T11:00:00.000Z")), .done, "a week without activity")
        let marked = "2026-12-25T11:30:00.000Z"
        XCTAssertEqual(group(thread("a", triage: ThreadTriage(state: "done", at: marked))), .done)
        XCTAssertEqual(group(thread("a", triage: ThreadTriage(state: "later", at: marked))), .later)
        XCTAssertEqual(group(thread("a", at: "2026-12-25T11:45:00.000Z", triage: ThreadTriage(state: "done", at: marked))), .toRead, "activity brings it back")
        XCTAssertEqual(group(thread("a", triage: ThreadTriage(state: "later", at: marked, until: "2026-12-25T11:59:00.000Z"))), .toRead, "its time came")
    }

    func testSections() {
        let marked = "2026-12-25T11:30:00.000Z"
        let list = nodes([
            thread("asks", .awaitingApproval), thread("runs", .running), thread("done", triage: ThreadTriage(state: "done", at: marked)),
            thread("read", at: "2026-12-24T11:00:00.000Z"), thread("kid", parent: "read"),
        ])
        var options = ThreadListOptions()
        func kinds() -> [ThreadListSection.Kind] { ThreadList.sections(list, options, now: now).map(\.kind) }
        XCTAssertEqual(kinds(), [.threads], "nothing pinned: no empty heading")
        options.grouping = .project
        XCTAssertEqual(kinds(), [.project(project)])
        options.grouping = .status
        XCTAssertEqual(kinds(), [.status(.needsYou), .status(.working), .status(.toRead), .status(.done)])
        options.status = .working
        XCTAssertTrue(options.filtered)
        XCTAssertEqual(ThreadList.sections(list, options, now: now).flatMap(\.nodes).map(\.id), ["runs"])
        options = ThreadListOptions()
        XCTAssertEqual(ThreadList.sections(list, options, query: " KID ", now: now).flatMap(\.nodes).map(\.id), ["kid"], "a search reaches the threads under another")
        XCTAssertEqual(ThreadList.sections(list, options, query: "zzz", now: now), [])
        options.projectId = "other"
        XCTAssertEqual(kinds(), [])
    }

    private func moved(_ nodes: [ThreadNode], _ spots: [String: (Bool, Int?)]) -> [ThreadNode] {
        ThreadList.moved(nodes, spots.mapValues { ThreadSpot(pinned: $0.0, position: $0.1) })
    }

    private func ids(_ sections: [ThreadListSection]) -> [[String]] { sections.map { $0.nodes.map(\.id) } }

    func testAMoveShowsBeforeTheMacReportsIt() {
        let list = nodes([thread("a"), thread("b"), thread("kid", parent: "b")])
        let options = ThreadListOptions()
        let pinned = moved(list, ["b": (true, nil)])
        XCTAssertEqual(ids(ThreadList.sections(pinned, options, now: now)), [["b"], ["a"]])
        XCTAssertEqual(pinned.first { $0.id == "b" }?.children.map(\.id), ["kid"], "what is under it comes along")
        XCTAssertEqual(ThreadList.sections(moved(pinned, ["b": (false, nil)]), options, now: now).count, 1)
        XCTAssertEqual(moved(list, ["gone": (true, 1)]), list)
    }

    func testTheOwnersOrder() {
        let list = moved(nodes([thread("a"), thread("b"), thread("new"), thread("p"), thread("q"), thread("runs", .running)]),
                         ["a": (false, 2), "b": (false, 1), "runs": (false, 3), "p": (true, 2), "q": (true, 1)])
        var options = ThreadListOptions()
        XCTAssertEqual(ids(ThreadList.sections(list, options, now: now))[0], ["q", "p"], "Pinned keeps it by activity")
        XCTAssertEqual(ids(ThreadList.sections(list, options, now: now))[1].first, "runs")
        options.sort = .manual
        XCTAssertEqual(ids(ThreadList.sections(list, options, now: now))[1], ["new", "b", "a", "runs"], "one not placed yet comes first")
        options.sort = .name
        XCTAssertEqual(ids(ThreadList.sections(list, options, now: now))[0], ["p", "q"])
    }

    func testAThreadHeldOverTheList() {
        let sections = ThreadList.sections(moved(nodes([thread("a"), thread("b"), thread("c")]), ["a": (true, 1), "b": (false, 1), "c": (false, 2)]), {
            var o = ThreadListOptions(); o.sort = .manual; return o
        }(), now: now)
        func at(_ id: String, _ pinned: Bool, _ before: String?) -> [[String]] { ids(ThreadList.placed(sections, ThreadPlace(id: id, pinned: pinned, before: before))) }
        XCTAssertEqual(at("c", false, "b"), [["a"], ["c", "b"]])
        XCTAssertEqual(at("c", true, "a"), [["c", "a"], ["b"]])
        XCTAssertEqual(at("a", false, nil), [["b", "c", "a"]], "Pinned goes with its last thread")
        XCTAssertEqual(ThreadList.place(of: "b", in: sections), ThreadPlace(id: "b", pinned: false, before: "c"))
        XCTAssertEqual(ThreadList.place(of: "a", in: sections), ThreadPlace(id: "a", pinned: true, before: nil))
    }

    func testTheOrderSentHoldsThreadsAFilterLeavesOut() {
        let list = moved(nodes(["a", "b", "c", "d"].map { thread($0) }), ["a": (false, 1), "b": (false, 2), "c": (false, 3), "d": (false, 4)])
        let shown = [ThreadListSection(kind: .threads, nodes: list.filter { $0.id == "a" || $0.id == "c" }.sorted { $0.id < $1.id })]
        XCTAssertEqual(ThreadList.order(list, .manual, ThreadPlace(id: "c", pinned: false, before: "a"), in: shown), ["c", "a", "b", "d"])
        XCTAssertEqual(ThreadList.order(list, .manual, ThreadPlace(id: "a", pinned: false, before: nil), in: shown), ["b", "c", "a", "d"])
        XCTAssertEqual(ThreadList.order(list, .activity, ThreadPlace(id: "a", pinned: true, before: nil), in: shown), ["a"])
    }

    func testTheNewCallsSayWhatTheContractAsks() {
        XCTAssertEqual(SteerCall.pin(threadId: "t", pinned: true).payload, .object(["threadId": .string("t"), "pinned": .bool(true)]))
        XCTAssertEqual(SteerCall.place(threadId: "t", pinned: false, order: ["u", "t"]).payload, .object(["threadId": .string("t"), "pinned": .bool(false), "order": .array([.string("u"), .string("t")])]))
        XCTAssertEqual(SteerCall.setEffort(threadId: "t", effort: nil).payload, .object(["threadId": .string("t"), "effort": .null]))
        XCTAssertEqual(SteerCall.mark(threadId: "t", state: "later").payload, .object(["threadId": .string("t"), "mark": .object(["state": .string("later")])]))
        XCTAssertEqual(SteerCall.mark(threadId: "t", state: nil).payload, .object(["threadId": .string("t"), "mark": .null]))
    }
}
