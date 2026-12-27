import CryptoKit
import XCTest
@testable import AftermathKit

/// iPhone M5 (spec §7.3): the board mirror, `WatchBoard` across reconnects, the contract version
/// kept for Settings, and "Unpair this iPhone" (a signed `POST /unpair`).
final class BoardAndUnpairTests: XCTestCase {
    let lan = "192.168.1.5:7801"
    let tailnet = "100.64.0.2:7801"

    func paired(_ host: FakeHost, routes: [String]) -> PairedHost {
        PairedHost(hostId: host.hostId, hostPub: host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: routes, owner: true)
    }

    static let boardJSON = #"""
    {"projectId":"p1","maxRunning":3,"runningAll":1,"autoPull":true,"git":null,"mergePaused":false,"mergeAuto":true,
     "cards":[
      {"id":"c1","projectId":"p1","column":"todo","rank":"a0","title":"Plan","threadId":null,"badge":null,"queuePosition":null,"liveKind":null,"createdBy":null,"updatedAt":"2026-12-07T10:00:00.000Z"},
      {"id":"c2","projectId":"p1","column":"in_progress","rank":"a0","title":"Fix login","threadId":"t2","badge":"queued","queuePosition":2,"liveKind":"agent","createdBy":"Claude","updatedAt":"2026-12-07T10:00:00.000Z"},
      {"id":"c3","projectId":"p1","column":"in_progress","rank":"a1","title":"Tests","threadId":"t3","badge":"tests-failed","queuePosition":null,"liveKind":null,"createdBy":null,"updatedAt":"2026-12-07T10:00:00.000Z"},
      {"id":"c4","projectId":"p1","column":"test","rank":"a0","title":"E2E","threadId":"t4","badge":"starting","queuePosition":null,"liveKind":"test","createdBy":null,"updatedAt":"2026-12-07T10:00:00.000Z"},
      {"id":"c5","projectId":"p1","column":"review","rank":"a0","title":"Odd","threadId":"t5","badge":"brand-new-badge","queuePosition":null,"liveKind":null,"createdBy":null,"updatedAt":"2026-12-07T10:00:00.000Z"},
      {"id":"c6","projectId":"p1","column":"someday","rank":"a0","title":"Future column","threadId":null,"badge":null,"updatedAt":"x"},
      {"projectId":"p1","column":"todo","title":"no id: dropped"}
     ]}
    """#

    func testTheBoardDecodesTolerantlyWithTheBoardsWords() throws {
        let board = try JSONDecoder().decode(BoardSnapshot.self, from: Data(Self.boardJSON.utf8))
        XCTAssertEqual(board.projectId, "p1")
        XCTAssertEqual(board.cards.map(\.id), ["c1", "c2", "c3", "c4", "c5", "c6"])
        XCTAssertEqual(board.cards(in: .inProgress).map(\.id), ["c2", "c3"])
        XCTAssertNil(board.cards[5].columnKind)
        XCTAssertNil(board.cards[0].threadId)
        XCTAssertEqual(board.cards.map(\.badgeText), [nil, "Queued #2", "Tests failed", "Testing…", "Brand new badge", nil])
        XCTAssertEqual(board.cards[2].badge?.tone, .failed)
        XCTAssertEqual(board.cards[4].badge, .other("brand-new-badge"))
        XCTAssertEqual(board.cards[4].badge?.isAttention, false)
        XCTAssertEqual(board.attentionCount(in: .inProgress), 1)
        XCTAssertEqual(board.attentionCount(in: .verify), 0)
        XCTAssertEqual(board.cards(in: .verify).map(\.id), ["c4", "c5"])
        XCTAssertEqual(BoardColumn(rawValue: "review"), .verify)
        XCTAssertEqual(BoardColumn(rawValue: "test"), .verify)
        XCTAssertEqual(BoardColumn.allCases.map(\.label), ["Backlog", "To do", "In progress", "Verify", "Merge", "Done"])
    }

    /// Cloud 4b: a card a paired account made carries who ("by {name}"); the owner's own carries none.
    func testACardMadeOverARemoteLinkNamesItsAccount() throws {
        let json = #"""
        {"projectId":"p1","cards":[
          {"id":"c1","column":"todo","rank":"a0","title":"Remote","createdBy":null,"createdByAccount":{"accountId":"r-ayse","name":"Ayşe","remote":true},"updatedAt":"x"},
          {"id":"c2","column":"todo","rank":"a1","title":"Local","createdBy":null,"updatedAt":"x"}
        ]}
        """#
        let board = try JSONDecoder().decode(BoardSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(board.cards[0].createdByAccount?.accountId, "r-ayse")
        XCTAssertEqual(board.cards[0].createdByAccount?.name, "Ayşe")
        XCTAssertNil(board.cards[1].createdByAccount)
    }

    /// Card keys: a card carries its human key ("AFT-12"), a project its key prefix; an older
    /// server sends neither, and both decode as nil.
    func testCardKeysDecodeWhenPresentAndNilFromAnOlderServer() throws {
        let json = #"""
        {"projectId":"p1","cards":[
          {"id":"c1","projectId":"p1","key":"AFT-12","column":"todo","rank":"a0","title":"Keyed","updatedAt":"x"},
          {"id":"c2","projectId":"p1","column":"todo","rank":"a1","title":"Old server","updatedAt":"x"}
        ]}
        """#
        let board = try JSONDecoder().decode(BoardSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(board.cards.map(\.id), ["c1", "c2"])
        XCTAssertEqual(board.cards[0].key, "AFT-12")
        XCTAssertNil(board.cards[1].key)

        let projects = try JSONDecoder().decode([Project].self, from: Data(#"""
        [{"id":"p1","name":"Aftermath","path":"/x","createdAt":"x","cardKey":"AFT"},
         {"id":"p2","name":"Old","path":null,"createdAt":null}]
        """#.utf8))
        XCTAssertEqual(projects.map(\.cardKey), ["AFT", nil])
    }

    /// Goals 2: a goal is no card in a column; a child card finds its goal; an archived goal is no goal.
    func testGoalsAreKeptOutOfTheColumnsAndNamedOnTheirCards() throws {
        let json = #"""
        {"projectId":"p1","cards":[
          {"id":"g1","column":"in_progress","rank":"a0","title":"Ship it","kind":"goal","progress":{"done":1,"total":2},"updatedAt":"x"},
          {"id":"g2","column":"backlog","rank":"a0","title":"Old goal","kind":"goal","badge":"cancelled","progress":{"done":0,"total":0},"updatedAt":"x"},
          {"id":"c1","column":"in_progress","rank":"a1","title":"child","parentId":"g1","badge":"needs-approval","updatedAt":"x"},
          {"id":"c2","column":"in_progress","rank":"a2","title":"loose","updatedAt":"x"}
        ]}
        """#
        let board = try JSONDecoder().decode(BoardSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(board.cards(in: .inProgress).map(\.id), ["c1", "c2"])
        XCTAssertEqual(board.attentionCount(in: .inProgress), 1)
        XCTAssertEqual(board.goals.map(\.id), ["g1"])
        XCTAssertEqual(board.goals.first?.progress?.text, "1/2")
        XCTAssertEqual(board.goal(of: board.cards[2])?.title, "Ship it")
        XCTAssertNil(board.goal(of: board.cards[3]))
    }

    func testThePickerOpensWhereTheOwnerIsNeeded() {
        let none = BoardSnapshot(projectId: "p", cards: [BoardCard(id: "a", column: "todo", title: "a")])
        XCTAssertEqual(none.suggestedColumn, .inProgress)
        let live = BoardSnapshot(projectId: "p", cards: [BoardCard(id: "a", column: "review", title: "a", badge: .reviewing)])
        XCTAssertEqual(live.suggestedColumn, .verify)
        let needs = BoardSnapshot(projectId: "p", cards: [
            BoardCard(id: "a", column: "review", title: "a", badge: .reviewing),
            BoardCard(id: "b", column: "test", title: "b", badge: .needsApproval),
        ])
        XCTAssertEqual(needs.suggestedColumn, .verify)
        XCTAssertEqual(needs.cards(in: .verify).map(\.id), ["a", "b"])
        XCTAssertEqual(needs.attentionCount(in: .verify), 1)
        XCTAssertEqual(BoardCard(id: "s", column: "in_progress", title: "s", badge: .starting, liveKind: "review").badgeText, "Reviewing…")
        XCTAssertEqual(BoardCard(id: "s", column: "in_progress", title: "s", badge: .starting, liveKind: "setup").badgeText, "Setting up e2e…")
        XCTAssertEqual(BoardCard(id: "s", column: "in_progress", title: "s", badge: .starting).badgeText, "Starting…")
        XCTAssertEqual(BoardCard(id: "q", column: "todo", title: "q", badge: .queued).badgeText, "Queued")
    }

    func testTheBoardIsFollowedAcrossAReconnect() async throws {
        let host = FakeHost(reachable: [lan])
        let payloads = PayloadLog()
        let board = try JSONDecoder().decode(JSONValue.self, from: Data(Self.boardJSON.utf8))
        host.handler = { tag, payload, id, socket in
            switch tag {
            case "GetHostInfo": socket.push(FakeHost.success(id, .object(["contract": .string("1.1"), "hostName": .string("Studio")])))
            case "WatchBoard":
                payloads.append(payload)
                socket.push(FakeHost.chunk(id, [board]))
            default: break
            }
        }
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
        await conn.start()
        let seen = BoardLog()
        let follow = Task { await conn.followBoard("p1", apply: { seen.append($0) }) }
        try await eventually("first board") { seen.count == 1 }
        host.sockets.last!.socket.drop()
        try await eventually("board again after the drop") { seen.count == 2 }
        XCTAssertEqual(payloads.all.map { $0["projectId"]?.stringValue }, ["p1", "p1"])
        XCTAssertEqual(seen.last?.cards.count, 6)
        follow.cancel()
        await conn.stop()
    }

    func testTheContractIsKeptForSettingsEvenOnAnotherMajor() async throws {
        let host = FakeHost(reachable: [lan])
        host.contract = "2.3"
        let changes = HostLog()
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        await conn.onHostChange { changes.append($0) }
        await conn.start()
        try await eventually("update needed") { await conn.state == .updateNeeded(.appTooOld) }
        XCTAssertEqual(changes.last?.contract, "2.3")
        // A stored host from before M5 (no `contract` key) still decodes.
        let old = #"[{"hostId":"h","hostPub":"k","hostName":"n","deviceId":"d","routes":[],"owner":true,"pairedAt":"2026-12-07T10:00:00Z"}]"#
        let store = MemoryStore()
        try store.set("hosts.v1", Data(old.utf8))
        XCTAssertEqual(HostStore(store: store).hosts().first?.contract, nil)
        XCTAssertEqual(HostStore(store: store).hosts().count, 1)
        await conn.stop()
    }

    func testUnpairSignsAPostOnTheLiveRouteAndStops() async throws {
        let host = FakeHost(reachable: [lan])
        host.handler = { tag, _, id, socket in
            if tag == "GetHostInfo" { socket.push(FakeHost.success(id, .object(["contract": .string("1.1"), "hostName": .string("Studio")]))) }
        }
        host.files = { _ in (204, Data()) }
        let key = SoftDeviceKey()
        let conn = HostConnection(host: paired(host, routes: [lan]), key: key, transport: host, pingInterval: nil)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        try await conn.unpair()
        let state = await conn.state
        XCTAssertEqual(state, .unpaired)
        let request = try XCTUnwrap(host.fetched.last)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "http://\(lan)/unpair")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Aftermath-Device"), "dev-1")
        let ts = try XCTUnwrap(request.value(forHTTPHeaderField: "Aftermath-Ts"))
        let nonce = try XCTUnwrap(request.value(forHTTPHeaderField: "Aftermath-Nonce"))
        let sig = try XCTUnwrap(Base64URL.decode(request.value(forHTTPHeaderField: "Aftermath-Sig")!))
        let pub = try P256.Signing.PublicKey(x963Representation: key.publicPoint)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: sig), for: canonicalRequest(hostId: host.hostId, method: "POST", pathAndQuery: "/unpair", ts: ts, nonce: nonce)))
        // Stopped: nothing redials.
        let sockets = host.sockets.count
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(host.sockets.count, sockets)
    }

    func testUnpairWhileOfflineTriesEachRouteAndAcceptsAnEndedPairing() async throws {
        // Not connected (the upgrade is refused), the LAN is down, the tailnet says "already unpaired".
        let host = FakeHost(reachable: [tailnet])
        host.files = { _ in (401, Data()) }
        host.answerHeaders = { _ in ["Aftermath-Refusal": "unpaired"] }
        let conn = HostConnection(host: paired(host, routes: [lan, tailnet]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        try await conn.unpair()
        XCTAssertEqual(host.fetched.map { $0.url?.absoluteString }, ["http://\(tailnet)/unpair"])
        let state = await conn.state
        XCTAssertEqual(state, .unpaired)
    }

    func testUnpairFailsWhenNoRouteTakesIt() async throws {
        let host = FakeHost(reachable: [lan])
        host.files = { _ in (401, Data()) }
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        do {
            try await conn.unpair()
            XCTFail("a bare 401 is not an ended pairing")
        } catch let e as HostError {
            XCTAssertEqual(e, .unreachable("\(lan) answered 401"))
        }
        let unreachable = FakeHost(reachable: [])
        let offline = HostConnection(host: paired(unreachable, routes: [lan]), key: SoftDeviceKey(), transport: unreachable, pingInterval: nil)
        do {
            try await offline.unpair()
            XCTFail("no route answered")
        } catch let e as HostError {
            XCTAssertEqual(e, .unreachable("Can't reach \(lan)"))
        }
        XCTAssertTrue(HostConnection.unpairDone(status: 204, refusal: nil))
        XCTAssertFalse(HostConnection.unpairDone(status: 401, refusal: "bad-signature"))
    }
}

final class PayloadLog: @unchecked Sendable {
    let lock = NSLock()
    var items: [JSONValue] = []
    func append(_ v: JSONValue) { lock.withLock { items.append(v) } }
    var all: [JSONValue] { lock.withLock { items } }
}

final class BoardLog: @unchecked Sendable {
    let lock = NSLock()
    var items: [BoardSnapshot] = []
    func append(_ v: BoardSnapshot) { lock.withLock { items.append(v) } }
    var count: Int { lock.withLock { items.count } }
    var last: BoardSnapshot? { lock.withLock { items.last } }
}
