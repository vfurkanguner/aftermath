import CryptoKit
import XCTest
@testable import AftermathKit

/// What the Live Activity and the widgets show, from the glance a host seals.
final class GlanceTests: XCTestCase {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    var ms: Double { now.timeIntervalSince1970 * 1000 }

    func thread(_ id: String, _ state: GlanceThread.State, minutes: Double = 2, step: GlanceThread.Step? = nil, ask: GlanceThread.Ask? = nil, files: Int? = nil, turnId: String? = nil) -> GlanceThread {
        GlanceThread(id: id, title: "Title \(id)", state: state, since: ms - minutes * 60_000, step: step, ask: ask, files: files, turnId: turnId)
    }

    func glance(_ threads: [GlanceThread], host: String = "h", minutesOld: Double = 0, part: Bool = false) -> Glance {
        Glance(hostId: host, hostName: "Studio", at: ms - minutesOld * 60_000, threads: threads, working: threads.filter { $0.state == .working }.count, needs: threads.filter { $0.state == .needs }.count, part: part)
    }

    func card(_ g: Glance?, stale: Bool = false, look: LockLook = LockLook(), lockScreen: Bool = true) -> LiveCard {
        LiveCard(hostId: "h", glance: g, stale: stale, look: look, lockScreen: lockScreen)
    }

    // MARK: reading

    func testReadsWhatTheHostSendsAndIgnoresWhatItDoesNotKnow() throws {
        let json = #"{"v":1,"hostId":"h","hostName":"Studio","at":1000,"working":1,"needs":1,"later":true,"threads":[{"id":"a","title":"A","state":"needs","since":1,"line":"Wants to push","ask":{"requestId":"r","choices":["Email link","Google"]}},{"id":"b","title":"B","state":"resting","since":1},{"id":"c","title":"C","state":"working","since":2,"step":{"done":5,"of":13,"unit":"step"}}]}"#
        let g = try JSONDecoder().decode(Glance.self, from: Data(json.utf8))
        XCTAssertEqual(g.threads.map(\.id), ["a", "c"])
        XCTAssertEqual(g.threads[0].ask?.choices, ["Email link", "Google"])
        XCTAssertEqual(g.threads[1].words, "Step 6 of 13")
        XCTAssertFalse(g.part)
    }

    func testANotificationWithAGlanceItCannotReadStillShowsItsText() throws {
        let key = SymmetricKey(size: .bits256)
        let host = PairedHost(hostId: "h", hostPub: "k", hostName: "Studio", deviceId: "d", routes: [], owner: true)
        func seal(_ glance: Any) throws -> [AnyHashable: Any] {
            let plain: [String: Any] = ["v": 1, "kind": "turn", "hostId": "h", "title": "Shop", "body": "Done", "ts": 1, "glance": glance]
            let box = try AES.GCM.seal(JSONSerialization.data(withJSONObject: plain), using: key, authenticating: Data("d".utf8))
            return ["e": Base64URL.encode(try XCTUnwrap(box.combined))]
        }
        let good = try seal(["v": 1, "hostId": "h", "hostName": "Studio", "at": 5, "threads": [], "working": 0, "needs": 0])
        XCTAssertEqual(PushRewrite.glance(userInfo: good, hosts: [host], pushKey: { _ in key })?.at, 5)
        let odd = try seal(["v": 2])
        XCTAssertNil(PushRewrite.glance(userInfo: odd, hosts: [host], pushKey: { _ in key }))
        XCTAssertEqual(PushRewrite.display(userInfo: odd, hosts: [host], pushKey: { _ in key }).title, "Shop")
        // A host never speaks for another.
        let other = try seal(["v": 1, "hostId": "x", "hostName": "X", "at": 5, "threads": [], "working": 0, "needs": 0])
        XCTAssertNil(PushRewrite.glance(userInfo: other, hosts: [host], pushKey: { _ in key }))
    }

    // MARK: the Live Activity

    func testOneThreadAndWhatCanBeDoneAboutIt() {
        XCTAssertEqual(card(glance([thread("a", .working)])).buttons, .stop)
        XCTAssertEqual(card(glance([thread("a", .working)])).clock, now.addingTimeInterval(-120))
        XCTAssertEqual(card(glance([thread("a", .needs, ask: .init(requestId: "r"))])).buttons, .allow(requestId: "r"))
        XCTAssertEqual(card(glance([thread("a", .needs, ask: .init(requestId: "r", choices: ["A", "B"]))])).buttons, .choose(requestId: "r", choices: ["A", "B"]))
        // A plan, or a bigger question.
        XCTAssertEqual(card(glance([thread("a", .needs)])).buttons, .open)
        XCTAssertEqual(card(glance([thread("a", .done, files: 6)])).buttons, .review)
        XCTAssertEqual(card(glance([thread("a", .done)])).buttons, .open)
        XCTAssertEqual(card(glance([thread("a", .failed, turnId: "t")])).buttons, .retry(turnId: "t"))
        let quiet = LockLook(details: true, answers: false)
        XCTAssertEqual(card(glance([thread("a", .needs, ask: .init(requestId: "r"))]), look: quiet).buttons, .open)
        XCTAssertEqual(card(glance([thread("a", .working)]), look: quiet).buttons, .none)
    }

    func testSeveralAreAListWithWhatEndedInTheMeantime() {
        let c = card(glance([thread("a", .needs), thread("b", .working), thread("c", .done, minutes: 5), thread("old", .done, minutes: 90)]))
        guard case let .list(rows, count) = c.body else { return XCTFail("a list") }
        XCTAssertEqual(rows.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(count, 3)
        XCTAssertEqual(c.title, "3 threads")
        XCTAssertEqual(c.line, "1 needs you")
        // One at work beside one that ended is about the one at work.
        XCTAssertEqual(card(glance([thread("b", .working), thread("c", .done)])).title, "Title b")
        XCTAssertEqual(card(glance([thread("c", .done, minutes: 9), thread("d", .done, minutes: 1)])).title, "Title d")
    }

    func testAComputerThatStoppedTellingIsSaidToOnlyWhileSomethingRan() {
        let c = card(glance([thread("a", .needs, ask: .init(requestId: "r"))]), stale: true)
        XCTAssertEqual(c.line, "Studio is not answering")
        XCTAssertEqual(c.buttons, .none)
        XCTAssertFalse(card(glance([thread("a", .done)]), stale: true).offline)
    }

    func testWithoutDetailsTheLockScreenNamesNothing() {
        let look = LockLook(details: false, answers: true)
        let c = card(glance([thread("a", .needs, ask: .init(requestId: "r"))]), look: look)
        XCTAssertEqual([c.title, c.line], ["A thread needs you", "Unlock to see it"])
        XCTAssertEqual(c.buttons, .none)
        XCTAssertEqual(card(glance([thread("a", .working), thread("b", .working)]), look: look).title, "2 threads are running")
        XCTAssertEqual(card(glance([thread("a", .working)]), look: look, lockScreen: false).title, "Title a")
        XCTAssertEqual(card(nil).title, "Aftermath")
    }

    func testAButtonSurvivesItsIntentAndBecomesOneCall() throws {
        for act in [LockAct.allow(requestId: "r"), .deny(requestId: "r"), .choose(requestId: "r", index: 1), .stop, .retry(turnId: "t")] {
            XCTAssertEqual(LockAct(verb: act.verb, ref: act.ref), act)
        }
        XCTAssertNil(LockAct(verb: "always", ref: "r"))
        XCTAssertNil(LockAct(verb: "-1", ref: "r"))
        func body(_ act: LockAct) throws -> String { String(decoding: try RpcOnce.body(act.call(threadId: "t")), as: UTF8.self) }
        XCTAssertEqual(try body(.choose(requestId: "r", index: 1)), #"{"payload":{"choice":1,"requestId":"r","threadId":"t"},"tag":"AnswerQuestion"}"#)
        XCTAssertEqual(try body(.stop), #"{"payload":{"threadId":"t"},"tag":"InterruptTurn"}"#)
        XCTAssertEqual(try body(.retry(turnId: "u")), #"{"payload":{"threadId":"t","turnId":"u"},"tag":"TryAgain"}"#)
        XCTAssertEqual(String(decoding: try RpcOnce.body(.live(token: nil)), as: UTF8.self), #"{"payload":{"token":null},"tag":"SetLiveActivity"}"#)
    }

    func testLinksSurviveOddIdsAndNothingElseIsOne() throws {
        for link in [AppLink.thread(hostId: "h", threadId: "a b&t=c", review: true), .thread(hostId: "h", threadId: "t", review: false), .newThread(hostId: nil, projectId: nil), .newThread(hostId: "h", projectId: "p/1")] {
            XCTAssertEqual(AppLink(link.url), link)
        }
        for other in ["aftermath://pair?v=2&h=x&t=y", "aftermath://auth/callback?h=1", "aftermath://thread?h=x", "https://thread?h=x&t=y"] {
            XCTAssertNil(AppLink(try XCTUnwrap(URL(string: other))))
        }
    }

    // MARK: the store

    func testTheStoreKeepsTheNewestAndSaysWhenAWidgetWouldDiffer() throws {
        let store = GlanceStore(store: MemoryStore())
        XCTAssertTrue(store.save(glance([thread("a", .working)], minutesOld: 5)))
        XCTAssertFalse(store.save(glance([thread("a", .working)], minutesOld: 4)), "the same a little later")
        XCTAssertFalse(store.save(glance([], minutesOld: 6)), "older")
        XCTAssertFalse(store.save(glance([], part: true)), "some left out")
        XCTAssertTrue(store.save(glance([thread("a", .needs)], minutesOld: 3)))
        XCTAssertEqual(store.glance(hostId: "h")?.needs, 1)
        // Heard again after it was said to have gone quiet.
        XCTAssertTrue(store.save(glance([thread("a", .needs)], minutesOld: -8)))
        store.look = LockLook(details: false, answers: true)
        XCTAssertEqual(store.look.details, false)
        XCTAssertEqual(store.prefs, LivePrefs(on: true, threads: true, cards: false))
        store.newThread = NewThreadPlace(hostId: "h", projectId: "p", name: "atlas-web")
        XCTAssertEqual(store.newThread?.name, "atlas-web")
    }

    func testUnpairingTakesItsGlanceAlong() throws {
        let items = MemoryStore()
        let hosts = HostStore(store: items)
        try hosts.save(PairedHost(hostId: "h", hostPub: "k", hostName: "Mac", deviceId: "d", routes: [], owner: true))
        GlanceStore(store: items).save(glance([thread("a", .working)]))
        try hosts.remove("h")
        XCTAssertNil(GlanceStore(store: items).glance(hostId: "h"))
    }

    // MARK: the widgets

    func testTheBoardPutsEveryHostInOneList() {
        let b = WidgetBoard(paired: true, glances: [glance([thread("a", .working), thread("d", .done, minutes: 4)]), glance([thread("n", .needs, minutes: 1)], host: "h2")], now: now)
        XCTAssertEqual(b.rows.map(\.thread.id), ["n", "a", "d"])
        XCTAssertEqual([b.needs, b.working], [1, 1])
        XCTAssertEqual(b.asking?.hostId, "h2")
        XCTAssertNil(b.silence)
        XCTAssertEqual(b.lastEnded, now.addingTimeInterval(-240))
    }

    func testWhatRanLongAgoIsNotSaidToRun() {
        let old = glance([thread("a", .working, minutes: 20)], minutesOld: 12)
        let b = WidgetBoard(paired: true, glances: [old], now: now)
        XCTAssertEqual(b.silence, .init(hostName: "Studio", since: now.addingTimeInterval(-720)))
        XCTAssertEqual(b.working, 1)
        XCTAssertNil(b.lead)
        // Another one still answers: its threads count, the old one's are shown as old.
        let both = WidgetBoard(paired: true, glances: [old, glance([thread("b", .working)], host: "h2")], now: now)
        XCTAssertNil(both.silence)
        XCTAssertEqual(both.working, 1)
        XCTAssertEqual(both.rows.map(\.quiet), [false, true])
        // Nothing ran: old news is still true.
        XCTAssertNil(WidgetBoard(paired: true, glances: [glance([thread("d", .done)], minutesOld: 300)], now: now).silence)
    }

    func testAges() {
        func ago(_ minutes: Double) -> [String] { [Ago.short(now.addingTimeInterval(-minutes * 60), now: now), Ago.words(now.addingTimeInterval(-minutes * 60), now: now)] }
        XCTAssertEqual(ago(0), ["now", "just now"])
        XCTAssertEqual(ago(12), ["12m", "12 min ago"])
        XCTAssertEqual(ago(130), ["2h", "2h ago"])
        XCTAssertEqual(ago(60 * 50), ["2d", "2d ago"])
    }
}
