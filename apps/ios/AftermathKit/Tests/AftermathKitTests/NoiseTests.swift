import CryptoKit
import Foundation
import XCTest
@testable import AftermathKit

/// The cacophony vector the host also uses (`packages/server/src/remote/noise-vectors.json`, kept
/// byte-identical here by `iphone-noise-vectors.test.ts`).
struct NoiseVector: Decodable {
    struct Message: Decodable {
        let payload: String
        let ciphertext: String
    }

    let protocol_name: String
    let init_prologue: String
    let init_static: String
    let init_ephemeral: String
    let init_remote_static: String
    let resp_prologue: String
    let resp_static: String
    let resp_ephemeral: String
    let handshake_hash: String
    let messages: [Message]

    static func load() throws -> NoiseVector {
        try JSONDecoder().decode(NoiseVector.self, from: Data(resource("noise-vectors", "json").utf8))
    }
}

func hexData(_ s: String) -> Data {
    var out = Data(capacity: s.count / 2)
    var i = s.startIndex
    while i < s.endIndex {
        let j = s.index(i, offsetBy: 2)
        out.append(UInt8(s[i ..< j], radix: 16)!)
        i = j
    }
    return out
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

final class Blake2sTests: XCTestCase {
    func testRFC7693Vectors() {
        XCTAssertEqual(Blake2s.hash(Data("abc".utf8)).hex, "508c5e8c327c14e2e1a72ba34eeb452f37458b209ed63a294d999b4c86675982")
        XCTAssertEqual(Blake2s.hash(Data()).hex, "69217a3079908094e11121d042354a7c1f55b6482ca1a51e1b250dfd1ed0eef9")
    }

    func testIncrementalMatchesOneShotAcrossBlockEdges() {
        for size in [63, 64, 65, 127, 128, 129, 1000] {
            let data = Data((0 ..< size).map { UInt8($0 & 0xFF) })
            var h = Blake2s.Hasher()
            for chunk in stride(from: 0, to: size, by: 7) { h.update(data[chunk ..< Swift.min(size, chunk + 7)]) }
            XCTAssertEqual(h.finalize(), Blake2s.hash(data), "size \(size)")
        }
        // A one-block message and a two-block one differ only in the counter and the final flag.
        XCTAssertNotEqual(Blake2s.hash(Data(count: 64)), Blake2s.hash(Data(count: 128)))
    }

    func testHmacLongKeyIsHashedFirst() {
        let key = Data(repeating: 7, count: 100)
        XCTAssertEqual(Blake2s.hmac(key: key, Data("x".utf8)), Blake2s.hmac(key: Blake2s.hash(key), Data("x".utf8)))
    }
}

final class NoiseTests: XCTestCase {
    func testTheVectorIsTheIKBlake2sOne() throws {
        let v = try NoiseVector.load()
        XCTAssertEqual(v.protocol_name, Noise.protocolName)
        XCTAssertGreaterThanOrEqual(v.messages.count, 4)
    }

    func testMatchesTheCacophonyVector() throws {
        let v = try NoiseVector.load()
        let s = try X25519Private(rawRepresentation: hexData(v.init_static))
        let rs = try X25519Private(rawRepresentation: hexData(v.resp_static))
        XCTAssertEqual(rs.publicKey.rawRepresentation.hex, v.init_remote_static)
        var initiator = try NoiseIKInitiator(prologue: hexData(v.init_prologue), s: s, rs: rs.publicKey.rawRepresentation, e: X25519Private(rawRepresentation: hexData(v.init_ephemeral)))
        var responder = NoiseIKResponder(prologue: hexData(v.resp_prologue), s: rs, e: try X25519Private(rawRepresentation: hexData(v.resp_ephemeral)))

        let m1 = try initiator.writeMessage1(hexData(v.messages[0].payload))
        XCTAssertEqual(m1.hex, v.messages[0].ciphertext)
        let r1 = try responder.readMessage1(m1)
        XCTAssertEqual(r1.payload.hex, v.messages[0].payload)
        XCTAssertEqual(r1.remoteStatic, s.publicKey.rawRepresentation)

        let w2 = try responder.writeMessage2(hexData(v.messages[1].payload))
        XCTAssertEqual(w2.message.hex, v.messages[1].ciphertext)
        let r2 = try initiator.readMessage2(w2.message)
        XCTAssertEqual(r2.payload.hex, v.messages[1].payload)
        XCTAssertEqual(r2.session.handshakeHash.hex, v.handshake_hash)
        XCTAssertEqual(w2.session.handshakeHash.hex, v.handshake_hash)

        // Transport messages alternate: initiator → responder on even indexes.
        for (i, m) in v.messages.enumerated().dropFirst(2) {
            let fromInitiator = i % 2 == 0
            let (sender, receiver) = fromInitiator ? (r2.session.send, w2.session.recv) : (w2.session.send, r2.session.recv)
            let c = try sender.encrypt(ad: Data(), hexData(m.payload))
            XCTAssertEqual(c.hex, m.ciphertext, "message \(i)")
            XCTAssertEqual(try receiver.decrypt(ad: Data(), c).hex, m.payload, "message \(i)")
        }
    }

    func testRandomKeysRoundTripAndEmptyPayloadSizes() throws {
        let hostStatic = X25519Private()
        let phoneStatic = X25519Private()
        let prologue = Noise.prologue(hostId: "host-1")
        var i = try NoiseIKInitiator(prologue: prologue, s: phoneStatic, rs: hostStatic.publicKey.rawRepresentation)
        var r = NoiseIKResponder(prologue: prologue, s: hostStatic)
        let m1 = try i.writeMessage1()
        XCTAssertEqual(m1.count, Noise.message1Bytes)
        XCTAssertEqual(try r.readMessage1(m1).remoteStatic, phoneStatic.publicKey.rawRepresentation)
        let m2 = try r.writeMessage2()
        XCTAssertEqual(m2.message.count, Noise.message2Bytes)
        let s = try i.readMessage2(m2.message).session
        let c = try s.send.encrypt(ad: Data(), Data("hello".utf8))
        XCTAssertEqual(try m2.session.recv.decrypt(ad: Data(), c), Data("hello".utf8))
        // Rekeyed on both sides, still in step.
        s.send.rekey()
        m2.session.recv.rekey()
        let c2 = try s.send.encrypt(ad: Data(), Data("again".utf8))
        XCTAssertEqual(try m2.session.recv.decrypt(ad: Data(), c2), Data("again".utf8))
    }

    func testAnotherPrologueOrHostStaticFails() throws {
        let hostStatic = X25519Private()
        let phoneStatic = X25519Private()
        var i = try NoiseIKInitiator(prologue: Noise.prologue(hostId: "host-1"), s: phoneStatic, rs: hostStatic.publicKey.rawRepresentation)
        var r = NoiseIKResponder(prologue: Noise.prologue(hostId: "host-2"), s: hostStatic)
        XCTAssertThrowsError(try r.readMessage1(try i.writeMessage1()))

        var i2 = try NoiseIKInitiator(prologue: Noise.prologue(hostId: "h"), s: phoneStatic, rs: X25519Private().publicKey.rawRepresentation)
        var r2 = NoiseIKResponder(prologue: Noise.prologue(hostId: "h"), s: hostStatic)
        XCTAssertThrowsError(try r2.readMessage1(try i2.writeMessage1()))
    }

    func testTamperingFailsAndKeepsTheNonce() throws {
        let hostStatic = X25519Private()
        var i = try NoiseIKInitiator(prologue: Data(), s: X25519Private(), rs: hostStatic.publicKey.rawRepresentation)
        var r = NoiseIKResponder(prologue: Data(), s: hostStatic)
        _ = try r.readMessage1(try i.writeMessage1())
        let m2 = try r.writeMessage2()
        var bad = m2.message
        bad[bad.count - 1] ^= 1
        var i2 = i
        XCTAssertThrowsError(try i2.readMessage2(bad))
        let s = try i.readMessage2(m2.message).session
        var c = try s.send.encrypt(ad: Data(), Data("x".utf8))
        c[0] ^= 1
        XCTAssertThrowsError(try m2.session.recv.decrypt(ad: Data(), c))
        XCTAssertEqual(m2.session.recv.n, 0)
    }
}
