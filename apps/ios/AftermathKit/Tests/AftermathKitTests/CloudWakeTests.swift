import Foundation
import XCTest
@testable import AftermathKit

/// The control plane as the phone sees it: its hosts' states, and every call made to it.
final class FakeControl: @unchecked Sendable {
    let lock = NSLock()
    private var _host: CloudHost
    private var _wakes = 0
    private var _looks = 0
    /// Answers `POST …/wake`; nil: "waking".
    var onWake: @Sendable (Int) throws -> CloudHost? = { _ in nil }

    init(_ state: CloudHost.State, held: CloudHost.Held? = nil, route: String? = nil) {
        _host = CloudHost(hostId: "host-1", state: state, held: held, route: route)
    }

    var host: CloudHost { get { lock.withLock { _host } } set { lock.withLock { _host = newValue } } }
    var wakes: Int { lock.withLock { _wakes } }
    var looks: Int { lock.withLock { _looks } }

    var control: CloudControl {
        CloudControl(hosts: { self.lock.withLock { self._looks += 1; return [self._host] } }, wake: { id in
            XCTAssertEqual(id, "host-1")
            let n = self.lock.withLock { self._wakes += 1; return self._wakes }
            let answer = try self.onWake(n) ?? CloudHost(hostId: "host-1", state: .waking)
            self.host = answer
            return answer
        })
    }
}

final class CloudCallTests: XCTestCase {
    func make(_ worker: FakeWorker) throws -> AccountService {
        let store = AccountTokenStore(store: MemoryStore())
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        try store.save(session(now: now))
        return AccountService(client: AccountClient(config: testConfig, http: worker, now: { now }), store: store, now: { now })
    }

    func testTheListIsAGetWithTheAccessTokenRetriedOnceWithAFreshOne() async throws {
        let worker = FakeWorker { request in
            if request.url?.path == "/token" { return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: Date(timeIntervalSince1970: 1_800_000_600)))) }
            XCTAssertEqual(request.httpMethod, "GET")
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer at-rt-0" { return (401, Data()) }
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer at-rt-1")
            return (200, Data(#"{"hosts":[{"hostId":"host-aaaa","state":"asleep","held":null,"endpoint":null}],"cloud":{"setUp":true}}"#.utf8))
        }
        let hosts = try await make(worker).cloudHosts()
        XCTAssertEqual(hosts, [CloudHost(hostId: "host-aaaa", state: .asleep)])
        XCTAssertEqual(worker.requests.map { $0.url!.path }, ["/cloud/hosts", "/token", "/cloud/hosts"])
    }

    func testAWakeIsAPostToThatHost() async throws {
        let worker = FakeWorker { request in
            if request.url?.path == "/token" { return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: Date(timeIntervalSince1970: 1_800_000_600)))) }
            XCTAssertEqual(request.httpMethod, "POST")
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer at-rt-0" { return (401, Data()) }
            return (200, Data(#"{"host":{"hostId":"host-aaaa","state":"waking","held":null,"endpoint":null}}"#.utf8))
        }
        let host = try await make(worker).wakeCloudHost("host-aaaa")
        XCTAssertEqual(host.state, .waking)
        XCTAssertEqual(worker.requests.map { $0.url!.path }, ["/cloud/hosts/host-aaaa/wake", "/token", "/cloud/hosts/host-aaaa/wake"])
    }

    func testARefusedWakeSaysWhy() async throws {
        for (status, body, expected) in [
            (402, #"{"error":"no_hours_left"}"#, WakeFailure.held(.hours)),
            (402, #"{"error":"package_needed"}"#, .held(.package)),
            (402, #"{"error":"new_reason"}"#, .held(.other)),
            (403, "{}", .notAllowed), (404, "{}", .notAllowed), (503, "{}", .failed),
        ] {
            let service = try make(FakeWorker { _ in (status, Data(body.utf8)) })
            do {
                _ = try await service.wakeCloudHost("host-aaaa")
                XCTFail("woken")
            } catch { XCTAssertEqual(error as? WakeFailure, expected) }
        }
        let worker = FakeWorker { _ in (200, Data()) }
        do { _ = try await make(worker).wakeCloudHost("../../token"); XCTFail("asked") } catch { XCTAssertEqual(error as? WakeFailure, .notAllowed) }
        XCTAssertTrue(worker.requests.isEmpty)
    }

    func testStatesAreReadAndUnknownOnesSayNothing() async throws {
        let body = #"""
        {"hosts":[
          {"hostId":"a","state":"running","held":null,"endpoint":"wss://5-6-7-8.sslip.io/noise?kind=cloud"},
          {"hostId":"b","state":"waking"}, {"hostId":"c","state":"wake_failed","held":"hours"},
          {"hostId":"d","state":"asleep","held":"package"}, {"hostId":"e","state":"asleep","held":"later"},
          {"hostId":"f","state":"hibernating"}, {"state":"asleep"}, 7]}
        """#
        let hosts = try CloudHost.list(Data(body.utf8))
        XCTAssertEqual(hosts, [
            CloudHost(hostId: "a", state: .running, route: "5-6-7-8.sslip.io:443"), CloudHost(hostId: "b", state: .waking),
            CloudHost(hostId: "c", state: .wakeFailed, held: .hours), CloudHost(hostId: "d", state: .asleep, held: .package),
            CloudHost(hostId: "e", state: .asleep, held: .other), CloudHost(hostId: "f", state: .other("hibernating")),
        ])
        XCTAssertThrowsError(try CloudHost.list(Data("{}".utf8)))
    }
}

/// Waking a host: one request, its new address dialed at once, and what was written sent once.
final class CloudWakeTests: XCTestCase {
    let old = "1-2-3-4.sslip.io:443"
    let new = "5-6-7-8.sslip.io:443"

    func pace(connect: Duration = .seconds(5), limit: Duration = .seconds(5)) -> CloudWaker.Pace {
        var p = CloudWaker.Pace()
        p.waking = .milliseconds(20)
        p.away = .milliseconds(20)
        p.asleep = .milliseconds(20)
        p.limit = limit
        p.connect = connect
        return p
    }

    /// A host nobody answers for yet; its backoff wait outlasts every test, so only a dial asked for connects it.
    func connect(_ host: FakeHost) async throws -> HostConnection {
        let paired = PairedHost(hostId: host.hostId, hostPub: host.hostPub, hostName: "Cloud", deviceId: "d", routes: [old], owner: true)
        let conn = HostConnection(host: paired, key: SoftDeviceKey(), transport: host, backoff: Backoff(base: 600, cap: 600, jitter: { 1 }), pingInterval: nil)
        await conn.start()
        try await eventually("unreachable") { if case .unreachable = await conn.state { true } else { false } }
        return conn
    }

    /// Serves what a connection and the tests ask; `sent` keeps the steering calls.
    func serve(_ host: FakeHost, _ sent: TagLog) {
        host.handler = { tag, payload, id, socket in
            switch tag {
            case "GetHostInfo": socket.push(FakeHost.success(id, .object(["contract": .string("1.1"), "hostName": .string("Cloud")])))
            case "GetHostRoutes": socket.push(FakeHost.success(id, .array([])))
            case "SendMessage", "RespondToApproval":
                sent.add(tag, payload)
                socket.push(FakeHost.success(id, .object(["turnId": .string("t")])))
            default: break
            }
        }
    }

    func up(_ host: FakeHost, _ control: FakeControl) {
        host.lock.withLock { host.reachable = [new] }
        control.host = CloudHost(hostId: "host-1", state: .running, route: new)
    }

    @MainActor
    func testAWrittenMessageWakesTheHostAndGoesOnce() async throws {
        let host = FakeHost(reachable: [])
        let sent = TagLog()
        serve(host, sent)
        let conn = try await connect(host)
        let control = FakeControl(.asleep)
        let waker = CloudWaker(control: control.control, pace: pace())
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "cloud-wake-\(UUID().uuidString)"))
        let outbox = Outbox(hostId: "host-1", defaults: defaults)
        // As `HostModel` does on every connection.
        let follow = Task { for await s in conn.states() { if case .connected = s { outbox.flush(on: conn); outbox.flush(on: conn) } } }
        defer { follow.cancel() }

        outbox.add("Hello", threadId: "th")
        let wake = Task { try await waker.wake("host-1", on: conn) }
        try await eventually("waking") { control.looks > 2 }
        XCTAssertEqual(outbox.messages.count, 1, "it waits while the host wakes")
        XCTAssertNil(Outbox(hostId: "host-1", defaults: defaults).messages.first?.error, "and over a relaunch")
        XCTAssertTrue(sent.all.isEmpty)
        up(host, control)
        try await wake.value
        try await eventually("sent") { outbox.messages.isEmpty }
        // The connection drops and comes back: nothing is said again.
        host.sockets.last!.socket.drop()
        try await eventually("connected again") {
            if await !conn.isOpen { await conn.checkNow() }
            return await conn.isOpen && host.sockets.count > 1
        }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(sent.all.map(\.0), ["SendMessage"])
        XCTAssertEqual(sent.all.first?.1["text"]?.stringValue, "Hello")
        XCTAssertEqual(control.wakes, 1)
        await conn.stop()
    }

    func testAnAnswerWakesTheHostAndGoesOnce() async throws {
        let host = FakeHost(reachable: [])
        let sent = TagLog()
        serve(host, sent)
        let conn = try await connect(host)
        let control = FakeControl(.asleep)
        control.onWake = { _ in self.up(host, control); return control.host }
        let waker = CloudWaker(control: control.control, pace: pace())
        try await conn.client(waking: waker).perform(.respond(threadId: "th", requestId: "r", .decide(.approve)))
        // Connected now: the next one asks nobody.
        _ = try await conn.client(waking: waker)
        XCTAssertEqual(sent.all.map(\.0), ["RespondToApproval"])
        XCTAssertEqual(control.wakes, 1)
        // Its new address took the old one's place, and is kept.
        let paired = await conn.host
        XCTAssertEqual(paired.routes, [new])
        XCTAssertEqual(paired.lastGoodRoute, new)
        await conn.stop()
    }

    func testCallsAtOnceAreOneRequest() async throws {
        let host = FakeHost(reachable: [])
        serve(host, TagLog())
        let conn = try await connect(host)
        let control = FakeControl(.asleep)
        let waker = CloudWaker(control: control.control, pace: pace())
        let calls = (0 ..< 5).map { _ in Task { try await waker.wake("host-1", on: conn) } }
        try await eventually("polling") { control.looks > 1 }
        up(host, control)
        for call in calls { try await call.value }
        XCTAssertEqual(control.wakes, 1)
        await conn.stop()
    }

    func testLookingNeverWakes() async throws {
        let host = FakeHost(reachable: [])
        serve(host, TagLog())
        let conn = try await connect(host)
        let control = FakeControl(.asleep)
        let waker = CloudWaker(control: control.control, pace: pace())
        await waker.away("host-1", conn)
        try await eventually("asleep") { await waker.presence(of: "host-1") == .asleep }
        await conn.checkNow()
        await conn.reconnectNow()
        try await eventually("looked on") { control.looks > 4 }
        XCTAssertEqual(control.wakes, 0)

        // Woken by the Mac meanwhile, at a new address: found without waking, or waiting.
        up(host, control)
        try await eventually("connected") { await conn.isOpen }
        XCTAssertEqual(control.wakes, 0)
        await waker.back("host-1", conn)
        let looks = control.looks
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertLessThanOrEqual(control.looks, looks + 1, "a connected host is not looked at")
        let after = await waker.presence(of: "host-1")
        XCTAssertNil(after)
        await conn.stop()
    }

    func testAHeldHostSaysWhyAndIsNotOffered() async throws {
        let conn = try await connect(FakeHost(reachable: []))
        for (held, words) in [(CloudHost.Held.hours, "This month's hours are used up."), (.package, "Its package ended.")] {
            let control = FakeControl(.asleep, held: held)
            control.onWake = { _ in throw WakeFailure.held(held) }
            let waker = CloudWaker(control: control.control, pace: pace())
            await waker.away("host-1", conn)
            try await eventually("held") { await waker.presence(of: "host-1") == .problem(.held(held)) }
            do { try await waker.wake("host-1", on: conn); XCTFail("woken") } catch { XCTAssertEqual((error as? WakeFailure)?.message, words) }
            let said = await waker.presence(of: "host-1")
            XCTAssertEqual(said, .problem(.held(held)))
            XCTAssertEqual(said?.offersWake, false)
            // Hours were added elsewhere.
            control.host = CloudHost(hostId: "host-1", state: .asleep)
            try await eventually("free") { await waker.presence(of: "host-1") == .asleep }
            await waker.back("host-1", conn)
        }
        await conn.stop()
    }

    func testAFailedWakeSaysSoAndCanBeTriedAgain() async throws {
        let host = FakeHost(reachable: [])
        serve(host, TagLog())
        let conn = try await connect(host)
        let control = FakeControl(.asleep)
        let waker = CloudWaker(control: control.control, pace: pace())
        let wake = Task { try await waker.wake("host-1", on: conn) }
        try await eventually("polling") { control.looks > 1 }
        let during = await waker.presence(of: "host-1")
        XCTAssertEqual(during, .waking)
        control.host = CloudHost(hostId: "host-1", state: .wakeFailed)
        do { try await wake.value; XCTFail("woken") } catch { XCTAssertEqual(error as? WakeFailure, .failed) }
        let failed = await waker.presence(of: "host-1")
        XCTAssertEqual(failed, .problem(.failed))
        XCTAssertEqual(failed?.offersWake, true)
        control.onWake = { _ in self.up(host, control); return control.host }
        try await waker.wake("host-1", on: conn)
        XCTAssertEqual(control.wakes, 2)
        await conn.stop()
    }

    /// Up, and not reached: said for as long as that is so, not only until the next look.
    func testAHostThatWokeButDoesNotAnswerKeepsSayingSo() async throws {
        let conn = try await connect(FakeHost(reachable: []))
        let control = FakeControl(.asleep)
        control.onWake = { [old] _ in CloudHost(hostId: "host-1", state: .running, route: old) }
        let waker = CloudWaker(control: control.control, pace: pace(connect: .milliseconds(20)))
        await waker.away("host-1", conn)
        do { try await waker.wake("host-1", on: conn); XCTFail("woken") } catch { XCTAssertEqual(error as? WakeFailure, .noAnswer) }
        let looks = control.looks
        try await eventually("looked on") { control.looks > looks + 3 }
        let said = await waker.presence(of: "host-1")
        XCTAssertEqual(said, .problem(.noAnswer))
        await waker.back("host-1", conn)
        let after = await waker.presence(of: "host-1")
        XCTAssertNil(after)
        await conn.stop()
    }

    func testAWakeThatNeverEndsIsGivenUp() async throws {
        let conn = try await connect(FakeHost(reachable: []))
        let waker = CloudWaker(control: FakeControl(.asleep).control, pace: pace(limit: .milliseconds(100)))
        do { try await waker.wake("host-1", on: conn); XCTFail("woken") } catch { XCTAssertEqual(error as? WakeFailure, .failed) }
        await conn.stop()
    }

    /// Asked in the seconds it was going to sleep, the server says "running" though it is leaving.
    func testAHostThatWasJustGoingToSleepIsAskedAgain() async throws {
        let host = FakeHost(reachable: [])
        serve(host, TagLog())
        let conn = try await connect(host)
        let control = FakeControl(.running, route: old)
        control.onWake = { [old] n in
            if n == 1 { return CloudHost(hostId: "host-1", state: .running, route: old) }
            self.up(host, control)
            return control.host
        }
        let waker = CloudWaker(control: control.control, pace: pace(connect: .milliseconds(300)))
        try await waker.wake("host-1", on: conn)
        XCTAssertEqual(control.wakes, 2)
        await conn.stop()
    }

    func testAnUnpairedHostEndsItsWake() async throws {
        let conn = try await connect(FakeHost(reachable: []))
        let control = FakeControl(.asleep)
        let waker = CloudWaker(control: control.control, pace: pace())
        let wake = Task { try await waker.wake("host-1", on: conn) }
        try await eventually("polling") { control.looks > 1 }
        await conn.stop()
        do { try await wake.value; XCTFail("woken") } catch {}
        let looks = control.looks
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(control.looks, looks)
    }
}

final class TagLog: @unchecked Sendable {
    let lock = NSLock()
    private var items: [(String, JSONValue)] = []
    func add(_ tag: String, _ payload: JSONValue) { lock.withLock { items.append((tag, payload)) } }
    var all: [(String, JSONValue)] { lock.withLock { items } }
}
