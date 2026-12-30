import CryptoKit
import XCTest
@testable import AftermathKit

/// iPhone M4: the Notification Service Extension's rewrite and the notification actions' `/rpc-once`.
final class PushRewriteTests: XCTestCase {
    let keyA = SymmetricKey(size: .bits256)
    let keyB = SymmetricKey(size: .bits256)
    lazy var hostA = PairedHost(hostId: "hA", hostPub: "k", hostName: "Mac Studio", deviceId: "dA", routes: ["10.0.0.2:7801"], owner: true)
    lazy var hostB = PairedHost(hostId: "hB", hostPub: "k", hostName: "VPS", deviceId: "dB", routes: [], owner: true)

    /// What the host's `sealPushEnvelope` makes: base64url(nonce ‖ ciphertext ‖ tag), AAD = device id.
    func seal(_ plain: [String: Any], key: SymmetricKey, deviceId: String) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: plain)
        let box = try AES.GCM.seal(data, using: key, authenticating: Data(deviceId.utf8))
        return Base64URL.encode(try XCTUnwrap(box.combined))
    }

    func approval(host: String = "hB") -> [String: Any] {
        ["v": 1, "kind": "approval", "hostId": host, "hostName": "VPS", "threadId": "t1", "requestId": "r1", "title": "aftermath · Fix login", "body": "Needs approval: Bash `npm test`", "ts": 1]
    }

    func keys(_ id: String) -> SymmetricKey? { id == "hA" ? keyA : id == "hB" ? keyB : nil }

    func testOpensWithTheHostWhoseKeyFits() throws {
        let e = try seal(approval(), key: keyB, deviceId: "dB")
        let shown = PushRewrite.display(userInfo: ["aps": ["thread-id": "h"], "e": e], hosts: [hostA, hostB], pushKey: keys)
        XCTAssertTrue(shown.opened)
        XCTAssertEqual(shown.title, "aftermath · Fix login")
        XCTAssertEqual(shown.body, "Needs approval: Bash `npm test`")
        XCTAssertEqual(shown.category, PushWire.categoryApproval)
        XCTAssertEqual(shown.threadIdentifier, "hB:t1")
        XCTAssertEqual(shown.userInfo, [PushWire.infoHostId: "hB", PushWire.infoThreadId: "t1", PushWire.infoRequestId: "r1", PushWire.infoKind: "approval"])
    }

    func testAQuestionOrAPlanOpensTheAppInsteadOfOfferingButtons() throws {
        for asks in ["question", "plan"] {
            var plain = approval()
            plain["asks"] = asks
            let shown = PushRewrite.display(userInfo: ["e": try seal(plain, key: keyB, deviceId: "dB")], hosts: [hostB], pushKey: keys)
            XCTAssertTrue(shown.opened)
            XCTAssertEqual(shown.category, PushWire.categoryTurn)
            XCTAssertEqual(shown.userInfo[PushWire.infoThreadId], "t1")
        }
    }

    func testAResolvedApprovalSaysAnsweredWithoutButtons() throws {
        var plain = approval()
        plain["kind"] = "approval-resolved"
        let shown = PushRewrite.display(userInfo: ["e": try seal(plain, key: keyB, deviceId: "dB")], hosts: [hostB], pushKey: keys)
        XCTAssertEqual(shown.body, "Answered")
        XCTAssertEqual(shown.category, PushWire.categoryTurn)
    }

    func testAnythingWrongFallsBackToNewActivity() throws {
        // Sealed for another device id (AAD), a host id that does not match, garbage, nothing.
        let wrongDevice = try seal(approval(), key: keyB, deviceId: "dX")
        let wrongHost = try seal(approval(host: "hA"), key: keyB, deviceId: "dB")
        for info: [AnyHashable: Any] in [["e": wrongDevice], ["e": wrongHost], ["e": "not-base64!"], [:]] {
            let shown = PushRewrite.display(userInfo: info, hosts: [hostA, hostB], pushKey: keys)
            XCTAssertFalse(shown.opened)
            XCTAssertEqual(shown.body, "New activity on your Mac")
            XCTAssertEqual(shown.category, PushWire.categoryTurn)
            XCTAssertEqual(shown.userInfo, [:])
        }
        XCTAssertEqual(PushRewrite.display(userInfo: [:], hosts: [hostA], pushKey: keys).body, "New activity on Mac Studio")
    }
}

final class SharedStoreTests: XCTestCase {
    func testAnOlderBuildsHostsAndPushKeysAreCarriedIntoTheSharedGroupOnce() throws {
        let legacy = MemoryStore()
        let old = HostStore(store: legacy)
        try old.save(PairedHost(hostId: "h", hostPub: "k", hostName: "Mac", deviceId: "d", routes: [], owner: true))
        let key = SymmetricKey(size: .bits256)
        try old.savePushKey(key, hostId: "h")
        let shared = HostStore(store: MemoryStore())
        shared.adopt(from: legacy)
        XCTAssertEqual(shared.hosts().map(\.hostId), ["h"])
        XCTAssertEqual(shared.pushKey(hostId: "h").map { $0.withUnsafeBytes { Data($0) } }, key.withUnsafeBytes { Data($0) })
        // Already adopted: a later pairing in the shared store is never overwritten.
        try shared.save(PairedHost(hostId: "h2", hostPub: "k", hostName: "VPS", deviceId: "d2", routes: [], owner: true))
        shared.adopt(from: legacy)
        XCTAssertEqual(Set(shared.hosts().map(\.hostId)), ["h", "h2"])
        // Moved, not copied: the originals are gone from the app's own group.
        XCTAssertNil(legacy.get(HostStore.hostsKey))
        XCTAssertNil(legacy.get("pushkey.h"))
    }

    func testAPushKeyLeftInTheOwnGroupByAnEarlierAdoptGoesOnceItsHostIsUnpaired() throws {
        // An M4 build adopted and left the originals; the host was unpaired since (only the shared
        // copy went). The next launch drops the leftover secret instead of keeping it for good.
        let legacy = MemoryStore()
        let old = HostStore(store: legacy)
        try old.save(PairedHost(hostId: "h", hostPub: "k", hostName: "Mac", deviceId: "d", routes: [], owner: true))
        try old.savePushKey(SymmetricKey(size: .bits256), hostId: "h")
        let sharedItems = MemoryStore()
        try sharedItems.set(HostStore.hostsKey, legacy.get(HostStore.hostsKey)!)
        let shared = HostStore(store: sharedItems)
        try shared.remove("h")
        shared.adopt(from: legacy)
        XCTAssertEqual(shared.hosts(), [])
        XCTAssertNil(shared.pushKey(hostId: "h"))
        XCTAssertNil(legacy.get("pushkey.h"))
        XCTAssertNil(legacy.get(HostStore.hostsKey))
    }

    func testAPushKeyThatFailsToCopyStaysForTheNextLaunch() throws {
        let legacy = MemoryStore()
        let old = HostStore(store: legacy)
        try old.save(PairedHost(hostId: "h", hostPub: "k", hostName: "Mac", deviceId: "d", routes: [], owner: true))
        try old.savePushKey(SymmetricKey(size: .bits256), hostId: "h")
        let failing = RefusingStore(refused: ["pushkey.h"])
        HostStore(store: failing).adopt(from: legacy)
        XCTAssertNotNil(legacy.get("pushkey.h"))
        XCTAssertNotNil(legacy.get(HostStore.hostsKey))
        // Next launch the copy works: moved, and nothing is left behind.
        failing.refused = []
        let shared = HostStore(store: failing)
        shared.adopt(from: legacy)
        XCTAssertNotNil(shared.pushKey(hostId: "h"))
        XCTAssertNil(legacy.get("pushkey.h"))
        XCTAssertNil(legacy.get(HostStore.hostsKey))
    }

    func testTheLegacyStoreIsScopedToTheOwnGroupAndOnlyWhenTheSharedGroupIsReal() {
        let shared = KeychainStore(accessGroup: "T.co.getaftermath.ios.shared")
        let legacy = SharedKeychain.legacy(shared: shared, ownGroup: "T.co.getaftermath.ios") as? KeychainStore
        XCTAssertEqual(legacy?.accessGroup, "T.co.getaftermath.ios")
        XCTAssertEqual(legacy?.service, shared.service)
        // Fallen back to the app's own items (unsigned build), or no own group: nothing to move —
        // an unscoped delete would reach the very items in use.
        XCTAssertNil(SharedKeychain.legacy(shared: KeychainStore(), ownGroup: "T.co.getaftermath.ios"))
        XCTAssertNil(SharedKeychain.legacy(shared: shared, ownGroup: nil))
        XCTAssertNil(SharedKeychain.legacy(shared: shared, ownGroup: "T.co.getaftermath.ios.shared"))
        XCTAssertNil(SharedKeychain.groupValue("$(AppIdentifierPrefix)co.getaftermath.ios"))
    }

    func testTheRegistrationPayloadIsHexAndItsGateway() {
        XCTAssertEqual(PushRegistration.payload(token: Data([0x0a, 0xff]), sandbox: true), .object(["token": .string("0aff"), "env": .string("sandbox")]))
        XCTAssertEqual(PushRegistration.payload(token: Data([1]), sandbox: false), .object(["token": .string("01"), "env": .string("production")]))
    }
}

/// A memory store whose writes to `refused` keys fail.
final class RefusingStore: SecretStore, @unchecked Sendable {
    let items = MemoryStore()
    var refused: Set<String>

    init(refused: Set<String>) { self.refused = refused }

    func get(_ key: String) -> Data? { items.get(key) }
    func set(_ key: String, _ data: Data) throws {
        if refused.contains(key) { throw StoreError(status: -25300) }
        try items.set(key, data)
    }
    func delete(_ key: String) { items.delete(key) }
}

final class TextLog: @unchecked Sendable {
    let lock = NSLock()
    var items: [String] = []
    func append(_ v: String) { lock.withLock { items.append(v) } }
    var all: [String] { lock.withLock { items } }
}

final class RpcOnceTests: XCTestCase {
    func testTheBodyIsTheAllowListShapeOnly() throws {
        let body = try RpcOnce.body(.respond(threadId: "t1", requestId: "r1", decision: .deny))
        XCTAssertEqual(String(decoding: body, as: UTF8.self), #"{"payload":{"decision":"deny","requestId":"r1","threadId":"t1"},"tag":"RespondToApproval"}"#)
        XCTAssertEqual(RpcOnce.Decision(action: PushWire.actionApprove), .approve)
        XCTAssertNil(RpcOnce.Decision(action: "APPROVE_ALWAYS"))
    }

    func testTheRequestIsSignedOverItsPath() throws {
        let key = SoftDeviceKey()
        let signer = RequestSigner(hostId: "hA", deviceId: "dA", key: key)
        let request = try RpcOnce.request(route: "10.0.0.2:7801", signer: signer, call: .respond(threadId: "t", requestId: "r", decision: .approve))
        // The body's SHA-256 rides in the signed query: the signature binds the body too.
        let body = try XCTUnwrap(request.httpBody)
        let digest = Base64URL.encode(Data(SHA256.hash(data: body)))
        XCTAssertEqual(request.url?.absoluteString, "http://10.0.0.2:7801/rpc-once?b=\(digest)")
        XCTAssertEqual(request.httpMethod, "POST")
        let ts = try XCTUnwrap(request.value(forHTTPHeaderField: Wire.headerTs))
        let nonce = try XCTUnwrap(request.value(forHTTPHeaderField: Wire.headerNonce))
        let sig = try XCTUnwrap(Base64URL.decode(try XCTUnwrap(request.value(forHTTPHeaderField: Wire.headerSig))))
        let signed = canonicalRequest(hostId: "hA", method: "POST", pathAndQuery: "/rpc-once?b=\(digest)", ts: ts, nonce: nonce)
        let pub = try P256.Signing.PublicKey(x963Representation: key.publicPoint)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: sig), for: signed))
    }

    func testTriesRoutesInOrderAndReportsWhatTheHostSaid() async throws {
        let host = PairedHost(hostId: "hA", hostPub: "k", hostName: "Mac", deviceId: "dA", routes: ["10.0.0.9:1", "10.0.0.2:1"], owner: true)
        let tried = TextLog()
        let answer: (Int, String) -> RpcOnce.Post = { status, body in
            { request in
                tried.append(request.url?.host ?? "")
                if request.url?.host == "10.0.0.9" { throw URLError(.cannotConnectToHost) }
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
            }
        }
        let ok = await RpcOnce.send(host: host, key: SoftDeviceKey(), call: .respond(threadId: "t", requestId: "r", decision: .approve), post: answer(200, #"{"ok":true}"#))
        XCTAssertEqual(ok, .answered)
        XCTAssertEqual(tried.all, ["10.0.0.9", "10.0.0.2"])
        let stale = await RpcOnce.send(host: host, key: SoftDeviceKey(), call: .respond(threadId: "t", requestId: "r", decision: .deny), post: answer(409, #"{"error":"ApprovalNotPending"}"#))
        XCTAssertEqual(stale, .refused("ApprovalNotPending"))
        let none = await RpcOnce.send(host: host, key: SoftDeviceKey(), call: .respond(threadId: "t", requestId: "r", decision: .deny), post: { _ in throw URLError(.timedOut) })
        XCTAssertEqual(none, .unreachable)
    }
}
