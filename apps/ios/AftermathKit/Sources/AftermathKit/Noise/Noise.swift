import CryptoKit
import Foundation

/*
 * `Noise_IK_25519_ChaChaPoly_BLAKE2s` (Noise rev. 34), the phone's side of the host's
 * `packages/server/src/remote/noise.ts` (spec 2026-12-07-remote-noise-e2e-design). CryptoKit's
 * X25519 and ChaChaPoly, `Blake2s` for the hash. Tested against the same cacophony vector.
 *
 *   IK:
 *     <- s
 *     ...
 *     -> e, es, s, ss
 *     <- e, ee, se
 *
 * The phone is always the initiator; the responder exists for the tests' in-memory host.
 */

public enum Noise {
    public static let protocolName = "Noise_IK_25519_ChaChaPoly_BLAKE2s"
    static let hashLen = 32
    static let dhLen = 32
    public static let tagLen = 16
    /// The largest Noise message (spec §3).
    public static let maxMessage = 65535
    /// Message 1 with an empty payload: e (32) + encrypted s (32 + 16) + encrypted payload (16).
    public static let message1Bytes = dhLen + dhLen + tagLen + tagLen
    /// Message 2 with an empty payload: e (32) + encrypted payload (16).
    public static let message2Bytes = dhLen + tagLen

    /// The prologue binds the host id (spec "Protocol").
    public static func prologue(hostId: String) -> Data { Data("aftermath-noise-v1\n\(hostId)".utf8) }
}

public enum NoiseError: Error, Equatable, Sendable {
    case badKey
    case dhFailed
    case decryptFailed
    case shortMessage
    case outOfOrder
    case nonceExhausted
    case messageTooLarge
    /// The transport state was destroyed (closed): nothing goes in or out, never in clear.
    case destroyed
}

typealias X25519Private = Curve25519.KeyAgreement.PrivateKey

func noiseDH(_ priv: X25519Private, _ pub: Data) throws -> Data {
    guard pub.count == Noise.dhLen, let key = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: pub) else { throw NoiseError.badKey }
    // CryptoKit refuses a low-order point (an all-zero result), as OpenSSL does on the host.
    guard let shared = try? priv.sharedSecretFromKeyAgreement(with: key) else { throw NoiseError.dhFailed }
    return shared.withUnsafeBytes { Data($0) }
}

/// Noise `HKDF(chaining_key, input_key_material, 2)`.
func noiseHKDF2(_ ck: Data, _ ikm: Data) -> (Data, Data) {
    let temp = Blake2s.hmac(key: ck, ikm)
    let out1 = Blake2s.hmac(key: temp, Data([1]))
    let out2 = Blake2s.hmac(key: temp, out1, Data([2]))
    return (out1, out2)
}

/// Noise `CipherState` (spec §5.1): ChaChaPoly, nonce `0⁴ ‖ LE64(n)`.
public final class NoiseCipherState: @unchecked Sendable {
    static let maxNonce = UInt64.max
    private var k: SymmetricKey?
    public private(set) var n: UInt64 = 0
    /// Set by `destroy()`: a key-less state is the handshake's pass-through, a destroyed one refuses.
    private var destroyed = false

    init(_ k: Data? = nil) { self.k = k.map { SymmetricKey(data: $0) } }

    static func nonce(_ n: UInt64) -> ChaChaPoly.Nonce {
        var bytes = Data(count: 4)
        withUnsafeBytes(of: n.littleEndian) { bytes.append(contentsOf: $0) }
        return try! ChaChaPoly.Nonce(data: bytes)
    }

    static func seal(_ k: SymmetricKey, _ n: UInt64, _ ad: Data, _ plaintext: Data) throws -> Data {
        let box = try ChaChaPoly.seal(plaintext, using: k, nonce: nonce(n), authenticating: ad)
        // `ciphertext` is a slice of the combined box: re-based so the result indexes from 0.
        var out = Data(box.ciphertext)
        out.append(box.tag)
        return out
    }

    public func encrypt(ad: Data, _ plaintext: Data) throws -> Data {
        guard !destroyed else { throw NoiseError.destroyed }
        guard let k else { return plaintext }
        guard n < Self.maxNonce else { throw NoiseError.nonceExhausted }
        let out = try Self.seal(k, n, ad, plaintext)
        n += 1
        return out
    }

    public func decrypt(ad: Data, _ ciphertext: Data) throws -> Data {
        guard !destroyed else { throw NoiseError.destroyed }
        guard let k else { return ciphertext }
        guard n < Self.maxNonce else { throw NoiseError.nonceExhausted }
        guard ciphertext.count >= Noise.tagLen else { throw NoiseError.shortMessage }
        let c = Data(ciphertext)
        let split = c.count - Noise.tagLen
        guard let box = try? ChaChaPoly.SealedBox(nonce: Self.nonce(n), ciphertext: c[c.startIndex ..< c.startIndex + split], tag: c[(c.startIndex + split)...]),
              let out = try? ChaChaPoly.open(box, using: k, authenticating: ad)
        else { throw NoiseError.decryptFailed }
        // The nonce only advances on success (spec §5.1).
        n += 1
        return out
    }

    /// Noise `REKEY()`: `k = ENCRYPT(k, maxnonce, zerolen, zeros)[0:32]`; the nonce is kept.
    public func rekey() {
        guard let k, let next = try? Self.seal(k, Self.maxNonce, Data(), Data(count: 32)) else { return }
        self.k = SymmetricKey(data: next.prefix(32))
    }

    /// Drops the key; the state is unusable after: encrypt and decrypt throw `destroyed`.
    public func destroy() {
        destroyed = true
        k = nil
        n = Self.maxNonce
    }
}

/// Noise `SymmetricState` (spec §5.2).
struct NoiseSymmetricState {
    private var ck: Data
    private(set) var h: Data
    private var cs = NoiseCipherState()

    init() {
        let name = Data(Noise.protocolName.utf8)
        h = name.count <= Noise.hashLen ? name + Data(count: Noise.hashLen - name.count) : Blake2s.hash(name)
        ck = h
    }

    mutating func mixKey(_ ikm: Data) {
        let (next, temp) = noiseHKDF2(ck, ikm)
        ck = next
        cs.destroy()
        cs = NoiseCipherState(temp)
    }

    mutating func mixHash(_ data: Data) { h = Blake2s.hash(h, data) }

    mutating func encryptAndHash(_ plaintext: Data) throws -> Data {
        let c = try cs.encrypt(ad: h, plaintext)
        mixHash(c)
        return c
    }

    mutating func decryptAndHash(_ ciphertext: Data) throws -> Data {
        let p = try cs.decrypt(ad: h, ciphertext)
        mixHash(ciphertext)
        return p
    }

    mutating func split() -> (NoiseCipherState, NoiseCipherState) {
        let (k1, k2) = noiseHKDF2(ck, Data())
        ck = Data()
        cs.destroy()
        return (NoiseCipherState(k1), NoiseCipherState(k2))
    }
}

/// The transport keys after a handshake, from this side's point of view.
public struct NoiseSession: Sendable {
    public let send: NoiseCipherState
    public let recv: NoiseCipherState
    public let handshakeHash: Data
}

/// The IK initiator: `writeMessage1`, then `readMessage2`.
public struct NoiseIKInitiator {
    private var ss = NoiseSymmetricState()
    private let s: Curve25519.KeyAgreement.PrivateKey
    private let e: Curve25519.KeyAgreement.PrivateKey
    private let rs: Data
    private var step = 0

    /// `e` is for the vectors only (a fixed ephemeral).
    public init(prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, rs: Data, e: Curve25519.KeyAgreement.PrivateKey? = nil) throws {
        guard rs.count == Noise.dhLen else { throw NoiseError.badKey }
        self.s = s
        self.rs = Data(rs)
        self.e = e ?? Curve25519.KeyAgreement.PrivateKey()
        ss.mixHash(prologue)
        ss.mixHash(self.rs)
    }

    /// `-> e, es, s, ss` + payload.
    public mutating func writeMessage1(_ payload: Data = Data()) throws -> Data {
        guard step == 0 else { throw NoiseError.outOfOrder }
        step = 1
        let ePub = e.publicKey.rawRepresentation
        ss.mixHash(ePub)
        ss.mixKey(try noiseDH(e, rs))
        let sCipher = try ss.encryptAndHash(s.publicKey.rawRepresentation)
        ss.mixKey(try noiseDH(s, rs))
        let p = try ss.encryptAndHash(payload)
        let out = ePub + sCipher + p
        guard out.count <= Noise.maxMessage else { throw NoiseError.messageTooLarge }
        return out
    }

    /// `<- e, ee, se` + payload; then the transport keys.
    public mutating func readMessage2(_ message: Data) throws -> (payload: Data, session: NoiseSession) {
        guard step == 1 else { throw NoiseError.outOfOrder }
        step = 2
        let m = Data(message)
        guard m.count >= Noise.message2Bytes else { throw NoiseError.shortMessage }
        let re = m.prefix(Noise.dhLen)
        ss.mixHash(re)
        ss.mixKey(try noiseDH(e, re))
        ss.mixKey(try noiseDH(s, re))
        let payload = try ss.decryptAndHash(m.dropFirst(Noise.dhLen))
        let hash = ss.h
        let (c1, c2) = ss.split()
        return (payload, NoiseSession(send: c1, recv: c2, handshakeHash: hash))
    }
}

/// The IK responder: the tests' stand-in host (the real one is `noise.ts`).
struct NoiseIKResponder {
    private var ss = NoiseSymmetricState()
    private let s: Curve25519.KeyAgreement.PrivateKey
    private let e: Curve25519.KeyAgreement.PrivateKey
    private var re = Data()
    private var rs = Data()
    private var step = 0

    init(prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, e: Curve25519.KeyAgreement.PrivateKey? = nil) {
        self.s = s
        self.e = e ?? Curve25519.KeyAgreement.PrivateKey()
        ss.mixHash(prologue)
        ss.mixHash(s.publicKey.rawRepresentation)
    }

    mutating func readMessage1(_ message: Data) throws -> (payload: Data, remoteStatic: Data) {
        guard step == 0 else { throw NoiseError.outOfOrder }
        step = 1
        let m = Data(message)
        guard m.count >= Noise.message1Bytes else { throw NoiseError.shortMessage }
        let re = m.prefix(Noise.dhLen)
        ss.mixHash(re)
        ss.mixKey(try noiseDH(s, re))
        let rs = try ss.decryptAndHash(m.dropFirst(Noise.dhLen).prefix(Noise.dhLen + Noise.tagLen))
        ss.mixKey(try noiseDH(s, rs))
        let payload = try ss.decryptAndHash(m.dropFirst(Noise.dhLen + Noise.dhLen + Noise.tagLen))
        self.re = Data(re)
        self.rs = rs
        return (payload, rs)
    }

    mutating func writeMessage2(_ payload: Data = Data()) throws -> (message: Data, session: NoiseSession) {
        guard step == 1 else { throw NoiseError.outOfOrder }
        step = 2
        let ePub = e.publicKey.rawRepresentation
        ss.mixHash(ePub)
        ss.mixKey(try noiseDH(e, re))
        ss.mixKey(try noiseDH(e, rs))
        let p = try ss.encryptAndHash(payload)
        let hash = ss.h
        let (c1, c2) = ss.split()
        return (ePub + p, NoiseSession(send: c2, recv: c1, handshakeHash: hash))
    }
}
