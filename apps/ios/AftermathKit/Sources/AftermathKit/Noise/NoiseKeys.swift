import CryptoKit
import Foundation

/*
 * The phone's Noise static (Noise spec "Keys", iPhone follow-up). A Mac derives its static from its
 * Ed25519 seed; the phone's signing key is a Secure Enclave P-256 key that cannot derive an X25519
 * one, so the phone keeps a random X25519 key per paired host in the Keychain, bound to the paired
 * device key by a P-256 signature the host checks (`verifyDeviceBinding`, `key_alg = p256`):
 *
 *   binding = Sign(deviceKey, "aftermath-noise-key-v1\n" ‖ id ‖ "\n" ‖ base64url(x25519Pub))
 *
 * `id` is this pairing's device id (the host signs the same shape with its host id).
 */

public enum NoiseKeys {
    public static let label = "aftermath-noise-key-v1"
    public static let path = "/noise-key"

    public static func bindingPayload(id: String, pub: String) -> Data { Data("\(label)\n\(id)\n\(pub)".utf8) }

    /// The phone's binding for its `deviceId`, signed with the paired device key.
    public static func sign(deviceKey: any DeviceKey, deviceId: String, pub: Data) throws -> NoiseBinding {
        let p = Base64URL.encode(pub)
        return NoiseBinding(pub: p, sig: Base64URL.encode(try deviceKey.sign(bindingPayload(id: deviceId, pub: p))))
    }

    /// The raw key of a well-formed base64url X25519 public key; nil otherwise.
    public static func pubBytes(_ pub: String) -> Data? {
        guard pub.count == 43, let raw = Base64URL.decode(pub), raw.count == 32 else { return nil }
        return raw
    }

    /// The host's binding, checked against the pinned host key: its raw static, or nil.
    public static func verifyHost(hostPub: String, hostId: String, binding: NoiseBinding) -> Data? {
        guard let raw = pubBytes(binding.pub), let pin = Base64URL.decode(hostPub), let sig = Base64URL.decode(binding.sig),
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pin),
              key.isValidSignature(sig, for: bindingPayload(id: hostId, pub: binding.pub))
        else { return nil }
        return raw
    }
}

/// `{ pub, sig }`: a `/noise-key` body, and the host's answer.
public struct NoiseBinding: Codable, Equatable, Sendable {
    public let pub: String
    public let sig: String

    public init(pub: String, sig: String) {
        self.pub = pub
        self.sig = sig
    }
}

/// Where the phone's per-host Noise statics live (`HostStore` in the app, memory in tests).
public protocol NoiseStatics: Sendable {
    /// This host's static, made and stored on first use.
    func noiseStatic(hostId: String) throws -> Curve25519.KeyAgreement.PrivateKey
    /// The stored static, if any (never makes one).
    func existingNoiseStatic(hostId: String) -> Curve25519.KeyAgreement.PrivateKey?
    func forgetNoiseStatic(hostId: String)
}

extension HostStore: NoiseStatics {
    func noiseKeyKey(_ hostId: String) -> String { "noisekey.\(hostId)" }

    public func noiseStatic(hostId: String) throws -> Curve25519.KeyAgreement.PrivateKey {
        try lock.withLock {
            if let data = store.get(noiseKeyKey(hostId)), let key = try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: data) { return key }
            let made = Curve25519.KeyAgreement.PrivateKey()
            try store.set(noiseKeyKey(hostId), made.rawRepresentation)
            return made
        }
    }

    public func existingNoiseStatic(hostId: String) -> Curve25519.KeyAgreement.PrivateKey? {
        lock.withLock { store.get(noiseKeyKey(hostId)).flatMap { try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: $0) } }
    }

    public func forgetNoiseStatic(hostId: String) {
        lock.withLock { store.delete(noiseKeyKey(hostId)) }
    }
}
