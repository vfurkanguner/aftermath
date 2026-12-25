import XCTest
@testable import AftermathKit

/// Dialing a host's addresses side by side: one that never answers must not hold up the others, and
/// a live connection survives the app coming back to the front.
final class DialRaceTests: XCTestCase {
    let lan = "192.168.1.5:7801"
    let lan2 = "10.0.0.7:7801"
    let tailnet = "100.64.0.2:7801"

    func host(_ reachable: Set<String>) -> FakeHost {
        let host = FakeHost(reachable: reachable)
        host.handler = { tag, _, id, socket in
            if tag == "GetHostInfo" { socket.push(FakeHost.success(id, (try? JSONValue.from(HostInfo(contract: "1.1", hostName: "Studio"))) ?? .null)) }
        }
        return host
    }

    func connection(_ host: FakeHost, _ routes: [String], lastGood: String? = nil) -> HostConnection {
        let paired = PairedHost(hostId: host.hostId, hostPub: host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: routes, lastGoodRoute: lastGood, owner: true)
        return HostConnection(host: paired, key: SoftDeviceKey(), transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
    }

    func testDeadAddressesDoNotHoldUpTheOneThatAnswers() async throws {
        let h = host([tailnet])
        h.silent = [lan, lan2]
        let conn = connection(h, [lan, lan2, tailnet], lastGood: lan)
        let began = ContinuousClock.now
        await conn.start()
        try await eventually("connected", timeout: 12) { await conn.state == .connected(route: self.tailnet) }
        XCTAssertLessThan(ContinuousClock.now - began, .seconds(2))
        let good = await conn.host.lastGoodRoute
        XCTAssertEqual(good, tailnet)
        await conn.stop()
    }

    func testTheLastGoodRouteAloneIsDialedWhenItAnswersAtOnce() async throws {
        let h = host([lan, tailnet])
        let conn = connection(h, [lan, tailnet], lastGood: tailnet)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.tailnet) }
        XCTAssertEqual(h.helloRoutes, [tailnet])
        await conn.stop()
    }

    func testALateSecondAnswerIsClosed() async throws {
        let h = host([lan, tailnet])
        h.delays = [lan: .milliseconds(450), tailnet: .milliseconds(200)]
        let conn = connection(h, [lan, tailnet])
        await conn.start()
        try await eventually("connected") { if case .connected = await conn.state { return true } else { return false } }
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(h.sockets.filter { !$0.socket.closed }.count, 1)
        await conn.stop()
    }

    func testComingBackKeepsAConnectionThatStillAnswers() async throws {
        let h = host([lan])
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        let socket = h.sockets[0].socket
        let answer = socket.onSend
        socket.onSend = { text in
            if text.contains("Ping") { socket.push(#"{"_tag":"Pong"}"#) } else { answer?(text) }
        }
        await conn.checkNow()
        XCTAssertEqual(h.sockets.count, 1)
        XCTAssertFalse(socket.closed)
        await conn.stop()
    }

    func testComingBackReplacesAConnectionThatWentSilent() async throws {
        let h = host([lan])
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        await conn.checkNow(within: .milliseconds(150))
        try await eventually("a new socket") { h.sockets.count == 2 }
        XCTAssertTrue(h.sockets[0].socket.closed)
        await conn.stop()
    }

    func testReconnectRestartsADialInProgress() async throws {
        let h = host([lan])
        h.silent = [lan]
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("dialing") { h.helloRoutes.count == 1 }
        h.lock.withLock { h.silent = [] }
        let began = ContinuousClock.now
        await conn.reconnectNow()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        XCTAssertLessThan(ContinuousClock.now - began, .seconds(1))
        await conn.stop()
    }

    func testACancelledDialClosesTheRelayItHeld() async throws {
        let h = host([RelayRoute.route])
        h.silent = [lan]
        let conn = connection(h, [lan])
        let dial = Task { try await conn.race([lan], relay: RelayRoute.route, oneByOne: false) }
        try await eventually("the relay answered") { !h.sockets.isEmpty }
        try await Task.sleep(for: .milliseconds(150))
        dial.cancel()
        _ = try? await dial.value
        try await eventually("closed") { h.sockets.allSatisfy(\.socket.closed) }
    }

    func testStopEndsADialInProgress() async throws {
        let h = host([lan])
        h.silent = [lan]
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("dialing") { h.helloRoutes.count == 1 }
        await conn.stop()
        try await Task.sleep(for: .milliseconds(200))
        let state = await conn.state
        XCTAssertEqual(state, .stopped)
        XCTAssertEqual(h.helloRoutes.count, 1)
    }
}
