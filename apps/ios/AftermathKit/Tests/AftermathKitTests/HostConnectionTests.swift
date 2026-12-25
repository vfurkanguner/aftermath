import CryptoKit
import XCTest
@testable import AftermathKit

/// The connection (spec §7.2): `/hello` against the pinned key, contract check, signed upgrade,
/// `GetHostInfo`, redial with backoff, and `SubscribeThread` resuming by seq.
final class HostConnectionTests: XCTestCase {
    let lan = "192.168.1.5:7801"
    let tailnet = "100.64.0.2:7801"

    func paired(_ host: FakeHost, routes: [String]) -> PairedHost {
        PairedHost(hostId: host.hostId, hostPub: host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: routes, owner: true)
    }

    func testHelloReadVerifiesTheProofAndReadsTheClock() throws {
        let key = Curve25519.Signing.PrivateKey()
        let pub = Base64URL.encode(key.publicKey.rawRepresentation)
        let sig = Base64URL.encode(try key.signature(for: Data("aftermath-host-v1\nh1\nchal".utf8)))
        let body = Data(#"{"hostId":"h1","sig":"\#(sig)","contract":"1.1"}"#.utf8)
        let now = Date(timeIntervalSince1970: 1_765_100_000)
        let r = try Hello.read(body, date: "Sun, 07 Dec 2025 09:33:30 GMT", hostId: "h1", hostPub: pub, challenge: "chal", now: now)
        XCTAssertEqual(r.contract, "1.1")
        XCTAssertEqual(r.clockOffsetMs, 10_000)
        XCTAssertThrowsError(try Hello.read(body, date: nil, hostId: "h1", hostPub: pub, challenge: "other")) { XCTAssertEqual($0 as? HostError, .notThisHost) }
        XCTAssertThrowsError(try Hello.read(body, date: nil, hostId: "h2", hostPub: pub, challenge: "chal")) { XCTAssertEqual($0 as? HostError, .notThisHost) }
        let otherPub = Base64URL.encode(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation)
        XCTAssertThrowsError(try Hello.read(body, date: nil, hostId: "h1", hostPub: otherPub, challenge: "chal")) { XCTAssertEqual($0 as? HostError, .notThisHost) }
    }

    func testBackoffDoublesToTheCapWithJitter() {
        var b = Backoff(jitter: { 1 })
        XCTAssertEqual((0 ..< 9).map { _ in b.next() }, [0.5, 1, 2, 4, 8, 10, 10, 10, 10])
        b.reset()
        XCTAssertEqual(b.next(), 0.5)
        var low = Backoff(jitter: { 0.8 })
        XCTAssertEqual(low.next(), 0.4, accuracy: 1e-9)
    }

    func testDialOrderIsLastGoodThenStoredAndLearnedRoutesComeLast() {
        var h = PairedHost(hostId: "h", hostPub: "k", hostName: "n", deviceId: "d", routes: [lan, tailnet], lastGoodRoute: tailnet, owner: true)
        XCTAssertEqual(h.dialOrder, [tailnet, lan])
        h.learn([HostRoute(kind: "tailnet", address: "studio.ts.net", port: 7801), HostRoute(kind: "tailnet", address: "100.64.0.2", port: 7801)])
        XCTAssertEqual(h.routes, [lan, tailnet, "studio.ts.net:7801"])
    }

    /// Serves GetHostInfo, GetHostRoutes and SubscribeThread over the fake host's sockets.
    func serve(_ host: FakeHost, events: [ThreadEvent] = [], afterSeqs: SeqLog? = nil, info: HostInfo = HostInfo(contract: "1.1", hostName: "Studio Mac")) {
        let raw = events.map { e -> JSONValue in
            .object(["threadId": .string(e.threadId), "seq": .number(Double(e.seq)), "turnId": .string(e.turnId), "body": .object(["type": .string("notice"), "text": .string("n\(e.seq)")])])
        }
        host.handler = { tag, payload, id, socket in
            switch tag {
            case "GetHostInfo": socket.push(FakeHost.success(id, (try? JSONValue.from(info)) ?? .null))
            case "GetHostRoutes": socket.push(FakeHost.success(id, .array([.object(["kind": .string("tailnet"), "address": .string("studio.ts.net"), "port": .number(7801)])])))
            case "SubscribeThread":
                let after = Int(payload["afterSeq"]?.numberValue ?? -1)
                afterSeqs?.append(after)
                let rest = raw.filter { Int($0["seq"]?.numberValue ?? 0) > after }
                if !rest.isEmpty { socket.push(FakeHost.chunk(id, rest)) }
            default: break
            }
        }
    }

    func testConnectsOnTheFirstRouteThatProvesWithASignedUpgrade() async throws {
        let host = FakeHost(reachable: [tailnet])
        host.helloDate = "Sun, 07 Dec 2025 09:33:30 GMT"
        serve(host)
        let key = SoftDeviceKey()
        let changes = HostLog()
        let conn = HostConnection(host: paired(host, routes: [lan, tailnet]), key: key, transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
        await conn.onHostChange { changes.append($0) }
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.tailnet) }
        let upgrade = try XCTUnwrap(host.sockets.first)
        XCTAssertEqual(upgrade.route, tailnet)
        XCTAssertEqual(upgrade.path, "/rpc")
        XCTAssertEqual(upgrade.headers["Aftermath-Device"], "dev-1")
        // The signature covers `GET /rpc` with the host's clock (from `/hello`'s Date header).
        let ts = try XCTUnwrap(upgrade.headers["Aftermath-Ts"])
        let nonce = try XCTUnwrap(upgrade.headers["Aftermath-Nonce"])
        let sig = try XCTUnwrap(Base64URL.decode(upgrade.headers["Aftermath-Sig"]!))
        let pub = try P256.Signing.PublicKey(x963Representation: key.publicPoint)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: sig), for: canonicalRequest(hostId: host.hostId, method: "GET", pathAndQuery: "/rpc", ts: ts, nonce: nonce)))
        // A host-clock timestamp (the Date header's moment), not ours.
        XCTAssertLessThan(abs(Int64(ts)! - 1_765_100_010_000), 5_000)
        // The name from GetHostInfo, the last good route and the learned tailnet route are kept.
        try await eventually("host learned") { changes.last?.routes.contains("studio.ts.net:7801") == true }
        XCTAssertEqual(changes.last?.hostName, "Studio Mac")
        XCTAssertEqual(changes.last?.lastGoodRoute, tailnet)
        await conn.stop()
    }

    func testAThreadResumesFromItsLastSeqAfterADrop() async throws {
        let host = FakeHost(reachable: [lan])
        let events = (1 ... 6).map { ThreadEvent(threadId: "th", seq: $0, turnId: "u", body: .turnStarted) }
        let afterSeqs = SeqLog()
        serve(host, events: Array(events.prefix(3)), afterSeqs: afterSeqs)
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
        await conn.start()
        let view = ViewBox()
        let follow = Task {
            await conn.followThread("th", lastSeq: { view.lastSeq }, apply: { view.fold($0) })
        }
        try await eventually("first three") { view.lastSeq == 3 }
        // The network drops; the host has three more events by the time the phone is back.
        serve(host, events: events, afterSeqs: afterSeqs)
        host.sockets.last!.socket.drop()
        try await eventually("all six") { view.lastSeq == 6 }
        XCTAssertEqual(afterSeqs.all, [0, 3])
        XCTAssertEqual(view.noticeSeqs, [1, 2, 3, 4, 5, 6])
        follow.cancel()
        await conn.stop()
    }

    func testReconnectNowRedialsALiveSocket() async throws {
        let host = FakeHost(reachable: [lan])
        serve(host)
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        await conn.reconnectNow()
        try await eventually("second socket") { host.sockets.count == 2 }
        try await eventually("connected again") { await conn.state == .connected(route: self.lan) }
        XCTAssertTrue(host.sockets[0].socket.closed)
        await conn.stop()
    }

    func testAnotherMajorIsNotDialed() async throws {
        let host = FakeHost(reachable: [lan])
        host.contract = "2.0"
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        await conn.start()
        try await eventually("update needed") { await conn.state == .updateNeeded(.appTooOld) }
        XCTAssertTrue(host.sockets.isEmpty)
        await conn.stop()
    }

    func testTryAgainConnectsOnceTheMacIsUpdated() async throws {
        let host = FakeHost(reachable: [lan])
        serve(host)
        let ours = host.contract
        host.contract = "0.3"
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        await conn.start()
        try await eventually("update needed") { await conn.state == .updateNeeded(.hostTooOld) }
        host.contract = ours
        await conn.reconnectNow()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        await conn.stop()
    }

    func testAnUpdatedMacIsFoundWithoutAsking() async throws {
        let host = FakeHost(reachable: [lan])
        serve(host)
        let ours = host.contract
        host.contract = "0.3"
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil, updateWait: 0.05)
        await conn.start()
        try await eventually("update needed") { await conn.state == .updateNeeded(.hostTooOld) }
        host.contract = ours
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        await conn.stop()
    }

    func testTheSignedRecheckWinsOverTheHint() async throws {
        let host = FakeHost(reachable: [lan])
        serve(host, info: HostInfo(contract: "0.3", hostName: "Old"))
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        await conn.start()
        try await eventually("update needed") { await conn.state == .updateNeeded(.hostTooOld) }
        await conn.stop()
    }

    func testAnEndedPairingStops() async throws {
        let host = FakeHost(reachable: [lan])
        host.upgradeRefusal = "unpaired"
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, pingInterval: nil)
        await conn.start()
        try await eventually("unpaired") { await conn.state == .unpaired }
    }

    func testNoRouteAnswersSoItRetries() async throws {
        let host = FakeHost(reachable: [])
        serve(host)
        let conn = HostConnection(host: paired(host, routes: [lan]), key: SoftDeviceKey(), transport: host, backoff: Backoff(jitter: { 0.02 }), pingInterval: nil)
        await conn.start()
        try await eventually("unreachable") { if case .unreachable = await conn.state { return true } else { return false } }
        host.lock.withLock { host.reachable = [lan] }
        try await eventually("connected after backoff") { await conn.state == .connected(route: self.lan) }
        await conn.stop()
    }
}

final class SeqLog: @unchecked Sendable {
    let lock = NSLock()
    var items: [Int] = []
    func append(_ v: Int) { lock.withLock { items.append(v) } }
    var all: [Int] { lock.withLock { items } }
}

final class HostLog: @unchecked Sendable {
    let lock = NSLock()
    var items: [PairedHost] = []
    func append(_ v: PairedHost) { lock.withLock { items.append(v) } }
    var last: PairedHost? { lock.withLock { items.last } }
}

final class ViewBox: @unchecked Sendable {
    let lock = NSLock()
    var view = ThreadView()
    var lastSeq: Int { lock.withLock { view.lastSeq } }
    func fold(_ events: [ThreadEvent]) { lock.withLock { view.fold(events) } }
    var noticeSeqs: [Int] {
        lock.withLock { view.turns.flatMap(\.parts).compactMap { if case let .notice(seq, _) = $0 { return seq } else { return nil } } }
    }
}
