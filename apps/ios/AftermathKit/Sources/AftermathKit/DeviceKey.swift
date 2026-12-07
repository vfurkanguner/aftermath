import CryptoKit
import Foundation

/// The phone's request-signing key (iPhone spec §4): P-256, raw `r ‖ s` signatures over SHA-256 of
/// the canonical bytes, the public key as the 65-byte uncompressed point.
public protocol DeviceKey: Sendable {
    /// `04 ‖ X ‖ Y`.
    var publicPoint: Data { get }
    /// What the key's storage keeps to load it again (a Secure Enclave blob, or the raw scalar).
    var storedRepresentation: Data { get }
    func sign(_ data: Data) throws -> Data
}

public extension DeviceKey {
    var publicKeyText: String { Base64URL.encode(publicPoint) }
}

/// A software key: tests, the simulator (`-AftermathSoftKeys YES`, Debug builds only), Macs without
/// a Secure Enclave.
public struct SoftDeviceKey: DeviceKey {
    let key: P256.Signing.PrivateKey

    public init() { key = P256.Signing.PrivateKey() }
    public init(rawRepresentation: Data) throws { key = try P256.Signing.PrivateKey(rawRepresentation: rawRepresentation) }

    public var publicPoint: Data { key.publicKey.x963Representation }
    public var storedRepresentation: Data { key.rawRepresentation }
    public func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

/// The real key: made in and never leaving the Secure Enclave. Usable after first unlock, without
/// biometry, so notification actions can sign in the background.
public struct SecureEnclaveDeviceKey: DeviceKey {
    let key: SecureEnclave.P256.Signing.PrivateKey

    public static var isAvailable: Bool { SecureEnclave.isAvailable }

    public init() throws {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error) else {
            throw error!.takeRetainedValue() as Error
        }
        key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
    }

    public init(dataRepresentation: Data) throws {
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: dataRepresentation)
    }

    public var publicPoint: Data { key.publicKey.x963Representation }
    public var storedRepresentation: Data { key.dataRepresentation }
    public func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

/// Signs requests for one paired host: the four `Aftermath-*` headers.
public struct RequestSigner: Sendable {
    public let hostId: String
    public let deviceId: String
    public let key: any DeviceKey
    /// Host clock minus ours, from `/hello`'s `Date` header (the clock that judges `ts`).
    public var clockOffsetMs: Int64

    public init(hostId: String, deviceId: String, key: any DeviceKey, clockOffsetMs: Int64 = 0) {
        self.hostId = hostId
        self.deviceId = deviceId
        self.key = key
        self.clockOffsetMs = clockOffsetMs
    }

    public func headers(method: String, pathAndQuery: String, now: Date = Date(), nonce: Data = Random.bytes(Wire.requestNonceBytes)) throws -> [String: String] {
        let ts = String(Int64((now.timeIntervalSince1970 * 1000).rounded(.down)) + clockOffsetMs)
        let nonceText = Base64URL.encode(nonce)
        let sig = try key.sign(canonicalRequest(hostId: hostId, method: method, pathAndQuery: pathAndQuery, ts: ts, nonce: nonceText))
        return [
            Wire.headerDevice: deviceId,
            Wire.headerTs: ts,
            Wire.headerNonce: nonceText,
            Wire.headerSig: Base64URL.encode(sig),
        ]
    }

    public func sign(_ request: inout URLRequest) throws {
        guard let url = request.url else { return }
        var pathAndQuery = url.path.isEmpty ? "/" : url.path
        if let query = url.query { pathAndQuery += "?\(query)" }
        for (name, value) in try headers(method: request.httpMethod ?? "GET", pathAndQuery: pathAndQuery) {
            request.setValue(value, forHTTPHeaderField: name)
        }
    }
}
