import CryptoKit
import XCTest
@testable import AftermathKit

/// iPhone spec §10: the host's vectors (`packages/server/src/remote/iphone-vectors.test.ts` writes
/// them) reproduced on the phone's side, byte for byte.
final class VectorsTests: XCTestCase {
    struct Vectors: Decodable {
        struct Request: Decodable { let hostId, method, pathAndQuery, ts, nonce: String }
        struct Inputs: Decodable {
            let hostSeed, deviceD, phoneKexD, hostKexD, hostId, deviceId, hostNonce, clientNonce, qrToken: String
            let request: Request
            let challenge, envelopeNonce, envelopePlain, pairUrl: String
        }
        struct Expected: Decodable {
            let hostPub, devicePub, phoneKexPub, hostKexPub, canonical, hostProofSig, sas, qrMac, pushKey, envelope, requestSig: String
        }
        let version: Int
        let inputs: Inputs
        let expected: Expected
    }

    var v: Vectors!

    override func setUpWithError() throws {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "vectors-v1", withExtension: "json", subdirectory: "Resources"))
        v = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }

    func b(_ text: String) throws -> Data { try XCTUnwrap(Base64URL.decode(text), text) }

    func testKeysFromFixedScalars() throws {
        let host = try Curve25519.Signing.PrivateKey(rawRepresentation: b(v.inputs.hostSeed))
        XCTAssertEqual(Base64URL.encode(host.publicKey.rawRepresentation), v.expected.hostPub)
        let device = try SoftDeviceKey(rawRepresentation: b(v.inputs.deviceD))
        XCTAssertEqual(device.publicKeyText, v.expected.devicePub)
        let phoneKex = try P256.KeyAgreement.PrivateKey(rawRepresentation: b(v.inputs.phoneKexD))
        XCTAssertEqual(Base64URL.encode(phoneKex.publicKey.x963Representation), v.expected.phoneKexPub)
    }

    func testCanonicalRequestAndTheHostsP256Signature() throws {
        let r = v.inputs.request
        let bytes = canonicalRequest(hostId: r.hostId, method: r.method, pathAndQuery: r.pathAndQuery, ts: r.ts, nonce: r.nonce)
        XCTAssertEqual(Base64URL.encode(bytes), v.expected.canonical)
        // The host verified this signature (made by Node with the same key): CryptoKit agrees.
        let pub = try P256.Signing.PublicKey(x963Representation: b(v.expected.devicePub))
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: b(v.expected.requestSig)), for: bytes))
        // And one made here verifies with the same public key (raw r‖s, 64 bytes).
        let device = try SoftDeviceKey(rawRepresentation: b(v.inputs.deviceD))
        let mine = try device.sign(bytes)
        XCTAssertEqual(mine.count, 64)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: mine), for: bytes))
    }

    func testHostProof() {
        XCTAssertTrue(HostProof.verify(hostPub: v.expected.hostPub, hostId: v.inputs.hostId, challenge: v.inputs.challenge, sig: v.expected.hostProofSig))
        XCTAssertFalse(HostProof.verify(hostPub: v.expected.hostPub, hostId: v.inputs.hostId, challenge: "other", sig: v.expected.hostProofSig))
        XCTAssertFalse(HostProof.verify(hostPub: v.expected.hostPub, hostId: "otherhost", challenge: v.inputs.challenge, sig: v.expected.hostProofSig))
    }

    func testCodeAndQRMac() {
        let code = PairingCrypto.code(hostPub: v.expected.hostPub, devicePub: v.expected.devicePub, pushKexPub: v.expected.phoneKexPub, hostPushKexPub: v.expected.hostKexPub, hostNonce: v.inputs.hostNonce, clientNonce: v.inputs.clientNonce)
        XCTAssertEqual(code, v.expected.sas)
        XCTAssertEqual(PairingCrypto.qrMac(token: v.inputs.qrToken, hostId: v.inputs.hostId, devicePub: v.expected.devicePub, pushKexPub: v.expected.phoneKexPub), v.expected.qrMac)
    }

    func testPushKeyBothWaysAndTheEnvelope() throws {
        let phone = try P256.KeyAgreement.PrivateKey(rawRepresentation: b(v.inputs.phoneKexD))
        let key = try PairingCrypto.pushKey(own: phone, peerPub: v.expected.hostKexPub, hostNonce: v.inputs.hostNonce, clientNonce: v.inputs.clientNonce, hostId: v.inputs.hostId, deviceId: v.inputs.deviceId)
        XCTAssertEqual(key.withUnsafeBytes { Base64URL.encode(Data($0)) }, v.expected.pushKey)
        let message = try PushEnvelope.open(v.expected.envelope, key: key, deviceId: v.inputs.deviceId)
        XCTAssertEqual(message.kind, "approval")
        XCTAssertEqual(message.title, "aftermath · Fix login")
        XCTAssertEqual(message.body, "Needs approval: Bash `npm test`")
        XCTAssertEqual(message.threadId, "t1")
        // Another device id (AAD) does not open it.
        XCTAssertThrowsError(try PushEnvelope.open(v.expected.envelope, key: key, deviceId: "other"))
    }

    func testPairLink() throws {
        let link = try XCTUnwrap(PairLink(string: v.inputs.pairUrl))
        XCTAssertEqual(link.hostId, v.inputs.hostId)
        XCTAssertEqual(link.hostPub, v.expected.hostPub)
        XCTAssertEqual(link.hostName, "Studio · Mac")
        XCTAssertEqual(link.routes, ["192.168.1.20:52345", "100.101.102.103:52345"])
        XCTAssertEqual(link.token, v.inputs.qrToken)
        XCTAssertNil(PairLink(string: "aftermath://pair?v=1&h=x&k=\(v.expected.hostPub)&t=\(v.inputs.qrToken)"))
        XCTAssertNil(PairLink(string: "https://pair?v=2"))
    }
}
