import CryptoKit
import XCTest
@testable import AftermathKit

/// The phone's `/pair` v2 steps against a host simulated with the same primitives.
final class PairingTests: XCTestCase {
    let hostKey = Curve25519.Signing.PrivateKey()
    var hostPub: String { Base64URL.encode(hostKey.publicKey.rawRepresentation) }

    func link(token: Data = Random.bytes(16)) -> PairLink {
        PairLink(string: "aftermath://pair?v=2&h=hostabc&k=\(hostPub)&n=Studio&a=127.0.0.1%3A5000&t=\(Base64URL.encode(token))")!
    }

    func testAFullPairingDerivesTheSamePushKeyAsTheHost() throws {
        let token = Random.bytes(16)
        let pairing = PhonePairing(link: link(token: token), deviceKey: SoftDeviceKey(), deviceName: "iPhone", appVersion: "1.0")
        let hello = pairing.hello()
        XCTAssertEqual(hello["v"] as? Int, 2)
        XCTAssertEqual(hello["devicePubAlg"] as? String, "p256")
        // The host checks the MAC with the token it minted.
        let mac = PairingCrypto.qrMac(token: Base64URL.encode(token), hostId: "hostabc", devicePub: hello["devicePub"] as! String, pushKexPub: hello["pushKexPub"] as! String)
        XCTAssertEqual(hello["qrMac"] as? String, mac)

        let hostKex = P256.KeyAgreement.PrivateKey()
        let hostNonce = Base64URL.encode(Random.bytes(32))
        try pairing.receiveHostHello(["hostId": "hostabc", "hostPub": hostPub, "hostNonce": hostNonce, "hostName": "Studio", "hostPushKexPub": Base64URL.encode(hostKex.publicKey.x963Representation)])
        XCTAssertEqual(pairing.code?.count, 6)
        let clientNonce = pairing.reveal()["clientNonce"] as! String
        XCTAssertEqual(PairingCrypto.commit(clientNonce: clientNonce), hello["commit"] as? String)

        let paired = try pairing.receiveEnd(["paired": true, "deviceId": "dev1", "pairedAs": "owner"])
        XCTAssertTrue(paired.owner)
        let hostSide = try PairingCrypto.pushKey(own: hostKex, peerPub: pairing.pushKexPub, hostNonce: hostNonce, clientNonce: clientNonce, hostId: "hostabc", deviceId: "dev1")
        XCTAssertEqual(paired.pushKey, hostSide)
    }

    func testAnotherHostKeyThanTheQRsEndsThePairing() {
        let pairing = PhonePairing(link: link(), deviceKey: SoftDeviceKey(), deviceName: "iPhone", appVersion: "1.0")
        let other = Base64URL.encode(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation)
        XCTAssertThrowsError(try pairing.receiveHostHello(["hostId": "hostabc", "hostPub": other, "hostNonce": Base64URL.encode(Random.bytes(32)), "hostPushKexPub": Base64URL.encode(P256.KeyAgreement.PrivateKey().publicKey.x963Representation)])) {
            XCTAssertEqual($0 as? PairingError, .hostKeyMismatch)
        }
        XCTAssertThrowsError(try pairing.receiveHostHello(["refused": "busy"])) { XCTAssertEqual($0 as? PairingError, .refused("busy")) }
    }

    func testRequestSignerHeadersVerifyAndCarryTheOffsetClock() throws {
        let key = SoftDeviceKey()
        let signer = RequestSigner(hostId: "hostabc", deviceId: "dev1", key: key, clockOffsetMs: 1500)
        let now = Date(timeIntervalSince1970: 1_765_000_000)
        let h = try signer.headers(method: "GET", pathAndQuery: "/rpc", now: now)
        XCTAssertEqual(h[Wire.headerTs], "1765000001500")
        let bytes = canonicalRequest(hostId: "hostabc", method: "GET", pathAndQuery: "/rpc", ts: h[Wire.headerTs]!, nonce: h[Wire.headerNonce]!)
        let pub = try P256.Signing.PublicKey(x963Representation: key.publicPoint)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: Base64URL.decode(h[Wire.headerSig]!)!), for: bytes))
        XCTAssertEqual(Base64URL.decode(h[Wire.headerNonce]!)?.count, 16)
    }

    func testBase64URLIsCanonicalOnly() {
        XCTAssertEqual(Base64URL.decode("AQID"), Data([1, 2, 3]))
        XCTAssertNil(Base64URL.decode("AQID="))
        XCTAssertNil(Base64URL.decode("AQ+D"))
        XCTAssertNil(Base64URL.decode("AR"))  // non-canonical trailing bits
        XCTAssertEqual(Base64URL.encode(Data([0xfb, 0xff])), "-_8")
    }
}
