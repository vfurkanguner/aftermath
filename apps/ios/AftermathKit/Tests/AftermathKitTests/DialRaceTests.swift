import CryptoKit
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
            if tag == "GetHostRoutes" { socket.push(FakeHost.success(id, .array([]))) }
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
        try await eventually("the silent one closed") { h.sockets[0].socket.closed }
        await conn.stop()
    }

    /// Pings are answered while `alive` says so.
    func answerPings(_ socket: FakeSocket, while alive: @escaping @Sendable () -> Bool = { true }) {
        let answer = socket.onSend
        socket.onSend = { [weak socket] text in
            if text.contains("Ping") { if alive() { socket?.push(#"{"_tag":"Pong"}"#) } } else { answer?(text) }
        }
    }

    /// A host dialed over Noise with a relay room; `lan` is known, and answers once it is in `reachable`.
    func relayed(_ h: FakeHost) -> HostConnection {
        let pub = Base64URL.encode(Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation)
        let paired = PairedHost(hostId: h.hostId, hostPub: h.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true, hostNoisePub: pub)
        let noise = NoiseSetup(statics: HostStore(store: MemoryStore()), relay: true) { _, _, _ in h }
        return HostConnection(host: paired, key: SoftDeviceKey(), transport: h, noise: noise, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
    }

    func testANetworkChangeKeepsARelayConnectionThatAnswers() async throws {
        let h = host([RelayRoute.route])
        let conn = relayed(h)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: RelayRoute.route) }
        answerPings(h.sockets[0].socket)
        for _ in 0 ..< 3 { await conn.checkNow(networkChanged: true, cellular: true) }
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertFalse(h.sockets[0].socket.closed)
        XCTAssertEqual(h.sockets.count, 1)
        await conn.stop()
    }

    func testBackOnTheMacsNetworkItMovesOffTheRelayWithoutAGap() async throws {
        let h = host([RelayRoute.route])
        let conn = relayed(h)
        let states = conn.states()
        let log = StateLog()
        let watch = Task { for await s in states { log.append(s) } }
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: RelayRoute.route) }
        answerPings(h.sockets[0].socket)
        h.lock.withLock { h.reachable = [lan, RelayRoute.route] }
        await conn.checkNow(networkChanged: true, cellular: false)
        try await eventually("on the LAN") { await conn.state == .connected(route: self.lan) }
        XCTAssertTrue(h.sockets[0].socket.closed)
        try await eventually("said") { log.all.last == .connected(route: self.lan) }
        XCTAssertEqual(Array(log.all.suffix(2)), [.connected(route: RelayRoute.route), .connected(route: lan)])
        watch.cancel()
        await conn.stop()
    }

    func testAQuietConnectionIsReplacedWithoutAGap() async throws {
        let h = host([lan])
        let paired = PairedHost(hostId: h.hostId, hostPub: h.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true)
        let conn = HostConnection(host: paired, key: SoftDeviceKey(), transport: h, pingInterval: .milliseconds(600))
        let states = conn.states()
        let log = StateLog()
        let watch = Task { for await s in states { log.append(s) } }
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        try await eventually("a second socket") { h.sockets.count == 2 }
        answerPings(h.sockets[1].socket)
        try await eventually("the first closed") { h.sockets[0].socket.closed }
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertFalse(h.sockets[1].socket.closed)
        XCTAssertEqual(log.all.filter { $0 == .connecting }.count, 1, "only the first dial says so")
        watch.cancel()
        await conn.stop()
    }

    func testAShortLossOfAllNetworksKeepsTheConnection() async throws {
        let h = host([lan])
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        let back = Flag()
        answerPings(h.sockets[0].socket) { back.on }
        h.lock.withLock { h.reachable = [] }
        await conn.checkNow(within: .milliseconds(50))
        try await eventually("a dial that failed") { h.helloRoutes.count >= 2 }
        back.on = true
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertFalse(h.sockets[0].socket.closed)
        let state = await conn.state
        XCTAssertEqual(state, .connected(route: lan))
        await conn.stop()
    }

    func testANetworkChangeRestartsTheOnlyDialLeft() async throws {
        let h = host([lan])
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        h.lock.withLock { h.silent = [lan] }
        await conn.checkNow(within: .milliseconds(20))
        try await eventually("dialing beside") { h.helloRoutes.count == 2 }
        h.sockets[0].socket.drop()
        try await eventually("no connection") { await conn.state == .connecting }
        h.lock.withLock { h.silent = [] }
        await conn.checkNow(networkChanged: true)
        try await eventually("connected again", timeout: 3) { await conn.state == .connected(route: self.lan) }
        await conn.stop()
    }

    func testASlowUploadIsNotCutByAnotherConnection() async throws {
        let h = host([lan])
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        let client = try await conn.connectedClient()
        let first = h.sockets[0].socket
        let upload = Task { try await client.call("Chunk") }
        try await eventually("sent") { first.sent.contains { $0.contains("Chunk") } }
        await conn.checkNow(within: .milliseconds(20))
        try await eventually("another is open") { h.sockets.count == 2 }
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertFalse(first.closed)
        let id = try XCTUnwrap(first.sentJSON.last { $0["tag"]?.stringValue == "Chunk" }?["id"]?.stringValue)
        first.push(FakeHost.success(id, .null))
        _ = try await upload.value
        await conn.stop()
    }

    func testAnUploadInProgressHoldsTheConnection() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: nil)
        await client.start()
        socket.onSend = { [weak socket] _ in socket?.push(FakeHost.success("1", .null)) }
        _ = try await client.call("Chunk")
        let early = await client.closeIfIdle(for: .milliseconds(200))
        XCTAssertFalse(early)
        try await Task.sleep(for: .milliseconds(250))
        let later = await client.closeIfIdle(for: .milliseconds(200))
        XCTAssertTrue(later)
    }

    func testStopClosesTheConnectionBeingOpenedBeside() async throws {
        let h = host([lan])
        let conn = connection(h, [lan])
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        h.delays = [lan: .milliseconds(200)]
        await conn.checkNow(within: .milliseconds(20))
        try await eventually("dialing beside") { h.helloRoutes.count == 2 }
        await conn.stop()
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertTrue(h.sockets.allSatisfy(\.socket.closed))
        let state = await conn.state
        XCTAssertEqual(state, .stopped)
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

final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var on: Bool {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

final class StateLog: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [ConnectionState] = []
    func append(_ s: ConnectionState) { lock.withLock { items.append(s) } }
    var all: [ConnectionState] { lock.withLock { items } }
}
