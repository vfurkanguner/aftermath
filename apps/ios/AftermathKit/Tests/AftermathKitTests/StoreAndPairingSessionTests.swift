import CryptoKit
import XCTest
@testable import AftermathKit

final class HostStoreTests: XCTestCase {
    func testSaveReplaceUpdateRemove() throws {
        let store = HostStore(store: MemoryStore())
        XCTAssertEqual(store.hosts(), [])
        let a = PairedHost(hostId: "a", hostPub: "k", hostName: "A", deviceId: "d1", routes: ["1.2.3.4:1"], owner: true, pairedAt: Date(timeIntervalSince1970: 1_000))
        try store.save(a)
        try store.save(PairedHost(hostId: "a", hostPub: "k", hostName: "A2", deviceId: "d2", routes: [], owner: true, pairedAt: Date(timeIntervalSince1970: 1_000)))
        XCTAssertEqual(store.hosts().map(\.deviceId), ["d2"])
        try store.update("a") { $0.lastGoodRoute = "x:1" }
        XCTAssertEqual(store.hosts().first?.lastGoodRoute, "x:1")
        try store.savePushKey(SymmetricKey(size: .bits256), hostId: "a")
        XCTAssertNotNil(store.pushKey(hostId: "a"))
        try store.remove("a")
        XCTAssertEqual(store.hosts(), [])
        XCTAssertNil(store.pushKey(hostId: "a"))
    }

    func testTheSoftDeviceKeyIsMadeOnceAndKept() throws {
        let memory = MemoryStore()
        let first = try DeviceKeyStore.loadOrCreate(store: memory, soft: true)
        let again = try DeviceKeyStore.loadOrCreate(store: memory, soft: true)
        XCTAssertEqual(first.publicPoint, again.publicPoint)
    }
}

/// `/pair` v2 over a scripted host socket: the phone reaches the code, confirms, and gets a host to store.
final class PairingSessionTests: XCTestCase {
    func testPairsOverTheFirstRouteThatProves() async throws {
        let host = FakeHost(reachable: ["10.0.0.2:7801"])
        let token = Base64URL.encode(Random.bytes(16))
        let url = "aftermath://pair?v=2&h=\(host.hostId)&k=\(host.hostPub)&n=Studio+Mac&a=10.0.0.9:7801,10.0.0.2:7801&t=\(token)"
        let link = try XCTUnwrap(PairLink(string: url))
        let hostKex = P256.KeyAgreement.PrivateKey()
        let hostNonce = Base64URL.encode(Random.bytes(32))
        let received = SeqLog()
        // The host's side: answers hello with its step 2, and confirm with `paired`.
        host.handler = { _, _, _, _ in }
        let transport = PairHost(base: host) { socket, message in
            if message["v"] != nil {
                received.append(1)
                socket.push(JSONValue.object(["hostId": .string(host.hostId), "hostPub": .string(host.hostPub), "hostNonce": .string(hostNonce), "hostName": .string("Studio Mac"), "hostPushKexPub": .string(Base64URL.encode(hostKex.publicKey.x963Representation))]))
            } else if message["clientNonce"] != nil {
                received.append(2)
            } else if message["confirm"] != nil {
                received.append(3)
                socket.push(JSONValue.object(["paired": .bool(true), "deviceId": .string("dev-9"), "pairedAs": .string("owner")]))
            }
        }
        let session = PairingSession(link: link, deviceKey: SoftDeviceKey(), deviceName: "iPhone", appVersion: "1.0", transport: transport)
        let code = try await session.reachCode()
        XCTAssertEqual(code.count, 6)
        XCTAssertEqual(received.all, [1, 2])
        let hello = try XCTUnwrap(transport.firstHello)
        XCTAssertNotNil(hello["qrMac"])
        XCTAssertEqual(hello["deviceKind"], .string("phone"))
        let (stored, paired) = try await session.confirm()
        XCTAssertEqual(stored.deviceId, "dev-9")
        XCTAssertEqual(stored.hostName, "Studio Mac")
        XCTAssertEqual(stored.routes, ["10.0.0.9:7801", "10.0.0.2:7801"])
        XCTAssertEqual(stored.lastGoodRoute, "10.0.0.2:7801")
        XCTAssertTrue(stored.owner)
        XCTAssertTrue(paired.owner)
        XCTAssertEqual(host.sockets.first?.path, "/pair")
    }
}

/// The fake host's `/hello`, with `/pair` sockets answered by `reply`.
final class PairHost: HostTransport, @unchecked Sendable {
    let base: FakeHost
    let reply: @Sendable (FakeSocket, JSONValue) -> Void
    let lock = NSLock()
    var hellos: [JSONValue] = []

    init(base: FakeHost, reply: @escaping @Sendable (FakeSocket, JSONValue) -> Void) {
        self.base = base
        self.reply = reply
    }

    var firstHello: JSONValue? { lock.withLock { hellos.first } }

    func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await base.fetch(request) }

    func get(_ url: URL, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse) {
        try await base.get(url, timeout: timeout)
    }

    func webSocket(_ url: URL, headers: [String: String], timeout: TimeInterval) -> TextSocket {
        let socket = base.webSocket(url, headers: headers, timeout: timeout) as! FakeSocket
        let reply = self.reply
        socket.onSend = { [weak socket, weak self] text in
            guard let socket, let m = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) else { return }
            if m["v"] != nil { self?.lock.withLock { self?.hellos.append(m) } }
            reply(socket, m)
        }
        return socket
    }
}
