import CryptoKit
import XCTest
@testable import AftermathKit

/// A transport onto the fake host that records the paths it carried. As the secure one, it refuses
/// (`NoiseRefused`) unless the host registered this static and it dials the host's static.
final class RecordingTransport: HostTransport, @unchecked Sendable {
    let inner: FakeHost
    let lock = NSLock()
    private var _paths: [String] = []
    var paths: [String] { lock.withLock { _paths } }
    let refused: @Sendable () -> Bool

    init(_ inner: FakeHost, refused: @escaping @Sendable () -> Bool = { false }) {
        self.inner = inner
        self.refused = refused
    }

    func note(_ url: URL) throws {
        lock.withLock { _paths.append(url.path) }
        if refused() { throw NoiseRefused(why: "test") }
    }

    func get(_ url: URL, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse) {
        try note(url)
        return try await inner.get(url, timeout: timeout)
    }

    func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try note(request.url!)
        return try await inner.fetch(request)
    }

    func webSocket(_ url: URL, headers: [String: String], timeout: TimeInterval) -> TextSocket {
        lock.withLock { _paths.append(url.path) }
        return inner.webSocket(url, headers: headers, timeout: timeout)
    }
}

/// The host's side of `/noise-key`: verifies the phone's P-256 binding, keeps its static, answers
/// its own binding (signed with the host key).
final class NoiseRegistry: @unchecked Sendable {
    let lock = NSLock()
    let hostStatic = X25519Private()
    var status = 200
    var signWith: Curve25519.Signing.PrivateKey?
    private var _registered: Data?
    private var _requests: [URLRequest] = []
    var registered: Data? { lock.withLock { _registered } }
    var requests: [URLRequest] { lock.withLock { _requests } }

    func install(on host: FakeHost, devicePoint: Data) {
        let hostKey = host.hostKey, hostId = host.hostId
        host.files = { [self] request in
            guard request.url?.path == NoiseKeys.path else { return (404, Data()) }
            lock.withLock { _requests.append(request) }
            let status = lock.withLock { self.status }
            guard status == 200 else { return (status, Data()) }
            guard let body = request.httpBody, let b = try? JSONDecoder().decode(NoiseBinding.self, from: body),
                  let raw = NoiseKeys.pubBytes(b.pub), let sig = Base64URL.decode(b.sig),
                  let pub = try? P256.Signing.PublicKey(x963Representation: devicePoint),
                  let ecdsa = try? P256.Signing.ECDSASignature(rawRepresentation: sig),
                  pub.isValidSignature(ecdsa, for: NoiseKeys.bindingPayload(id: "dev-1", pub: b.pub))
            else { return (400, Data()) }
            lock.withLock { _registered = raw }
            let hostPub = Base64URL.encode(hostStatic.publicKey.rawRepresentation)
            let signer = lock.withLock { signWith } ?? hostKey
            let hostSig = try! signer.signature(for: NoiseKeys.bindingPayload(id: hostId, pub: hostPub))
            return (200, try! JSONEncoder().encode(NoiseBinding(pub: hostPub, sig: Base64URL.encode(hostSig))))
        }
    }
}

final class NoiseConnectionTests: XCTestCase {
    let lan = "192.168.1.5:7801"

    struct Rig {
        let host: FakeHost
        let plain: RecordingTransport
        let registry: NoiseRegistry
        let statics: HostStore
        let key: SoftDeviceKey
        let secure: LockedBox<[RecordingTransport]>
        let alwaysRefuse: LockedBox<Bool>
    }

    func rig() -> Rig {
        let host = FakeHost(reachable: [lan])
        host.handler = { tag, _, id, socket in
            if tag == "GetHostInfo" { socket.push(FakeHost.success(id, .object(["contract": .string("1.2"), "hostName": .string("Studio")]))) }
        }
        let key = SoftDeviceKey()
        let registry = NoiseRegistry()
        registry.install(on: host, devicePoint: key.publicPoint)
        return Rig(host: host, plain: RecordingTransport(host), registry: registry, statics: HostStore(store: MemoryStore()), key: key, secure: LockedBox([]), alwaysRefuse: LockedBox(false))
    }

    func connection(_ r: Rig, paired: PairedHost? = nil) -> HostConnection {
        let hostStaticPub = r.registry.hostStatic.publicKey.rawRepresentation
        let noise = NoiseSetup(statics: r.statics) { [registry = r.registry, secure = r.secure, refuse = r.alwaysRefuse, host = r.host] hostId, s, rs in
            XCTAssertEqual(hostId, host.hostId)
            let mine = s.publicKey.rawRepresentation
            let t = RecordingTransport(host) { refuse.value || registry.registered != mine || rs != hostStaticPub }
            secure.mutate { $0.append(t) }
            return t
        }
        let p = paired ?? PairedHost(hostId: r.host.hostId, hostPub: r.host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true)
        return HostConnection(host: p, key: r.key, transport: r.plain, noise: noise, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
    }

    func securePaths(_ r: Rig) -> [String] { r.secure.value.flatMap(\.paths) }

    func testTheFirstDialRegistersThenEveryConnectionIsNoise() async throws {
        let r = rig()
        let changes = HostLog()
        let conn = connection(r)
        await conn.onHostChange { changes.append($0) }
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }

        // Plaintext: one host proof and the signed registration, nothing else.
        XCTAssertEqual(r.plain.paths, ["/hello", "/noise-key"])
        XCTAssertEqual(Array(securePaths(r).prefix(2)), ["/hello", "/rpc"])
        let request = try XCTUnwrap(r.registry.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Aftermath-Device"), "dev-1")
        XCTAssertNotNil(request.value(forHTTPHeaderField: "Aftermath-Sig"))
        // The registered static is the stored one; the host's binding is kept.
        XCTAssertEqual(r.registry.registered, try r.statics.noiseStatic(hostId: r.host.hostId).publicKey.rawRepresentation)
        let hostNoise = Base64URL.encode(r.registry.hostStatic.publicKey.rawRepresentation)
        let stored = await conn.host.hostNoisePub
        XCTAssertEqual(stored, hostNoise)
        XCTAssertTrue(changes.lock.withLock { changes.items }.contains { $0.hostNoisePub == hostNoise })

        // A reconnect does not register again.
        await conn.reconnectNow()
        try await eventually("two upgrades") { r.host.sockets.count == 2 }
        try await eventually("connected again") { await conn.state == .connected(route: self.lan) }
        XCTAssertEqual(r.plain.paths, ["/hello", "/noise-key"])
        XCTAssertEqual(r.host.sockets.count, securePaths(r).filter { $0 == "/rpc" }.count)
        await conn.stop()
    }

    func testFilesAndUnpairRunInsideNoise() async throws {
        let r = rig()
        let conn = connection(r)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        r.host.files = { _ in (200, Data("png".utf8)) }
        let got1 = try await conn.fetchFile("/files?cap=abc")
        XCTAssertEqual(got1, Data("png".utf8))
        r.host.files = { _ in (204, Data()) }
        try await conn.unpair()
        XCTAssertEqual(r.plain.paths, ["/hello", "/noise-key"])
        XCTAssertTrue(securePaths(r).contains("/files"))
        XCTAssertTrue(securePaths(r).contains("/unpair"))
    }

    func testARefusedHandshakeRegistersAgainOnceThenConnects() async throws {
        let r = rig()
        // Registered before, but the host lost it (its database was restored, say).
        var p = PairedHost(hostId: r.host.hostId, hostPub: r.host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true)
        p.hostNoisePub = Base64URL.encode(r.registry.hostStatic.publicKey.rawRepresentation)
        let conn = connection(r, paired: p)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        XCTAssertEqual(r.plain.paths, ["/hello", "/noise-key"])
        XCTAssertEqual(securePaths(r).first, "/hello")
        await conn.stop()
    }

    func testStillRefusedAfterRegisteringIsUnreachableAndNeverPlaintext() async throws {
        let r = rig()
        r.alwaysRefuse.mutate { $0 = true }
        var p = PairedHost(hostId: r.host.hostId, hostPub: r.host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true)
        p.hostNoisePub = Base64URL.encode(r.registry.hostStatic.publicKey.rawRepresentation)
        let conn = connection(r, paired: p)
        await conn.start()
        try await eventually("unreachable") {
            if case let .unreachable(why) = await conn.state { return why.contains("refused the encrypted connection") }
            return false
        }
        await conn.stop()
        XCTAssertFalse(r.plain.paths.contains("/rpc"))
        XCTAssertTrue(r.host.sockets.isEmpty)
        // Registered again exactly once per attempt.
        XCTAssertEqual(r.plain.paths.filter { $0 == "/noise-key" }.count, r.plain.paths.filter { $0 == "/hello" }.count)
    }

    func testAHostWithoutNoiseIsNeverDialedInPlaintext() async throws {
        let r = rig()
        r.registry.status = 404
        let conn = connection(r)
        await conn.start()
        try await eventually("unreachable") {
            if case let .unreachable(why) = await conn.state { return why.contains("Update Aftermath") }
            return false
        }
        await conn.stop()
        XCTAssertTrue(r.host.sockets.isEmpty)
        let noisePub = await conn.host.hostNoisePub
        XCTAssertNil(noisePub)
    }

    func testAHostBindingNotSignedByThePinnedKeyIsRefused() async throws {
        let r = rig()
        r.registry.signWith = Curve25519.Signing.PrivateKey()
        let conn = connection(r)
        await conn.start()
        try await eventually("unreachable") { await conn.state == .unreachable(HostError.notThisHost.message) }
        await conn.stop()
        XCTAssertTrue(r.host.sockets.isEmpty)
        let noisePub = await conn.host.hostNoisePub
        XCTAssertNil(noisePub)
    }

    func testAnEndedPairingIsUnpairedAtRegistration() async throws {
        let r = rig()
        r.registry.status = 401
        r.host.answerHeaders = { _ in ["Aftermath-Refusal": "unpaired"] }
        let conn = connection(r)
        await conn.start()
        try await eventually("unpaired") { await conn.state == .unpaired }
    }

    func testATakenKeyIsReplacedForTheNextAttempt() async throws {
        let r = rig()
        r.registry.status = 409
        let first = try r.statics.noiseStatic(hostId: r.host.hostId).publicKey.rawRepresentation
        let conn = connection(r)
        await conn.start()
        try await eventually("a second registration") { r.registry.requests.count >= 2 }
        await conn.stop()
        let pubs = r.registry.requests.compactMap { $0.httpBody.flatMap { try? JSONDecoder().decode(NoiseBinding.self, from: $0) }?.pub }
        XCTAssertEqual(pubs.first, Base64URL.encode(first))
        XCTAssertNotEqual(pubs[1], pubs[0])
    }
}

final class NoiseKeysTests: XCTestCase {
    func testBindingPayloadAndSignatures() throws {
        XCTAssertEqual(String(decoding: NoiseKeys.bindingPayload(id: "dev", pub: "AAA"), as: UTF8.self), "aftermath-noise-key-v1\ndev\nAAA")
        let key = SoftDeviceKey()
        let s = X25519Private()
        let b = try NoiseKeys.sign(deviceKey: key, deviceId: "dev", pub: s.publicKey.rawRepresentation)
        XCTAssertEqual(NoiseKeys.pubBytes(b.pub), s.publicKey.rawRepresentation)
        let pub = try P256.Signing.PublicKey(x963Representation: key.publicPoint)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: XCTUnwrap(Base64URL.decode(b.sig))), for: NoiseKeys.bindingPayload(id: "dev", pub: b.pub)))

        let host = Curve25519.Signing.PrivateKey()
        let hostPub = Base64URL.encode(host.publicKey.rawRepresentation)
        let hs = Base64URL.encode(X25519Private().publicKey.rawRepresentation)
        let good = NoiseBinding(pub: hs, sig: Base64URL.encode(try host.signature(for: NoiseKeys.bindingPayload(id: "h", pub: hs))))
        XCTAssertNotNil(NoiseKeys.verifyHost(hostPub: hostPub, hostId: "h", binding: good))
        XCTAssertNil(NoiseKeys.verifyHost(hostPub: hostPub, hostId: "other", binding: good))
        XCTAssertNil(NoiseKeys.verifyHost(hostPub: hostPub, hostId: "h", binding: NoiseBinding(pub: hs + "A", sig: good.sig)))
        XCTAssertNil(NoiseKeys.pubBytes("short"))
    }

    func testStaticsArePerHostAndGoWithThePairing() throws {
        let mem = MemoryStore()
        let store = HostStore(store: mem)
        let a = try store.noiseStatic(hostId: "a")
        XCTAssertEqual(try store.noiseStatic(hostId: "a").rawRepresentation, a.rawRepresentation)
        XCTAssertNotEqual(try store.noiseStatic(hostId: "b").rawRepresentation, a.rawRepresentation)
        XCTAssertNil(store.existingNoiseStatic(hostId: "c"))

        // Re-pairing the same host as a new device drops the old static; the same device keeps it.
        try store.save(PairedHost(hostId: "a", hostPub: "k", hostName: "A", deviceId: "d1", routes: [], owner: true))
        _ = try store.noiseStatic(hostId: "a")
        let kept = store.existingNoiseStatic(hostId: "a")?.rawRepresentation
        try store.save(PairedHost(hostId: "a", hostPub: "k", hostName: "A2", deviceId: "d1", routes: [], owner: true))
        XCTAssertEqual(store.existingNoiseStatic(hostId: "a")?.rawRepresentation, kept)
        try store.save(PairedHost(hostId: "a", hostPub: "k", hostName: "A", deviceId: "d2", routes: [], owner: true))
        XCTAssertNil(store.existingNoiseStatic(hostId: "a"))

        _ = try store.noiseStatic(hostId: "a")
        try store.remove("a")
        XCTAssertNil(store.existingNoiseStatic(hostId: "a"))
    }

    func testAHostSavedBeforeNoiseDecodesWithoutAStatic() throws {
        let old = #"[{"hostId":"h","hostPub":"k","hostName":"n","deviceId":"d","routes":["1.2.3.4:5"],"owner":true,"pairedAt":"2026-12-01T00:00:00Z"}]"#
        let mem = MemoryStore()
        try mem.set("hosts.v1", Data(old.utf8))
        let hosts = HostStore(store: mem).hosts()
        XCTAssertEqual(hosts.count, 1)
        XCTAssertNil(hosts[0].hostNoisePub)
    }
}

/// A value behind a lock, for closures the tests share.
final class LockedBox<T>: @unchecked Sendable {
    let lock = NSLock()
    private var _value: T
    init(_ value: T) { _value = value }
    var value: T { lock.withLock { _value } }
    func mutate(_ f: (inout T) -> Void) { lock.withLock { f(&_value) } }
}

final class RpcOnceNoiseTests: XCTestCase {
    func testApproveFromANotificationGoesThroughNoiseOnceRegistered() async throws {
        let statics = HostStore(store: MemoryStore())
        let used = LockedBox<[String]>([])
        let noise = NoiseSetup(statics: statics) { _, _, _ in
            let fake = FakeHost(reachable: ["1.2.3.4:5"])
            fake.files = { _ in used.mutate { $0.append("noise") }; return (200, Data()) }
            return fake
        }
        let plain: RpcOnce.Post = { request in
            used.mutate { $0.append("plain") }
            return (Data(), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        var host = PairedHost(hostId: "h", hostPub: "k", hostName: "Studio", deviceId: "d", routes: ["1.2.3.4:5"], owner: true)
        let key = SoftDeviceKey()

        // Before registering: the host's iPhone transition (signed plaintext).
        _ = await RpcOnce.send(host: host, key: key, call: .respond(threadId: "t", requestId: "r", decision: .approve), post: RpcOnce.post(for: host, noise: noise, plain: plain))
        XCTAssertEqual(used.value, ["plain"])

        // Registered: Noise.
        host.hostNoisePub = Base64URL.encode(X25519Private().publicKey.rawRepresentation)
        _ = try statics.noiseStatic(hostId: "h")
        let answered = await RpcOnce.send(host: host, key: key, call: .respond(threadId: "t", requestId: "r", decision: .approve), post: RpcOnce.post(for: host, noise: noise, plain: plain))
        XCTAssertEqual(answered, .answered)
        XCTAssertEqual(used.value, ["plain", "noise"])

        // Registered but the static is gone: never plaintext.
        statics.forgetNoiseStatic(hostId: "h")
        let lost = await RpcOnce.send(host: host, key: key, call: .respond(threadId: "t", requestId: "r", decision: .approve), post: RpcOnce.post(for: host, noise: noise, plain: plain))
        XCTAssertEqual(lost, .unreachable)
        XCTAssertEqual(used.value, ["plain", "noise"])
    }
}
