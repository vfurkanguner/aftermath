import CryptoKit
import Foundation

/// The link the host's "Pair a phone" QR code shows (iPhone spec §5.1):
/// `aftermath://pair?v=2&h=<hostId>&k=<hostPub>&n=<hostName>&a=<addr:port>,…&t=<token>`.
public struct PairLink: Equatable, Sendable {
    public let hostId: String
    public let hostPub: String
    public let hostName: String
    /// `address:port`, best first.
    public let routes: [String]
    public let token: String

    public init?(url: URL) {
        guard url.scheme == "aftermath", url.host == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        else { return nil }
        func value(_ name: String) -> String? { items.first(where: { $0.name == name })?.value }
        guard value("v") == String(Wire.pairProtocolVersion),
              let h = value("h"), !h.isEmpty,
              let k = value("k"), Base64URL.decode(k)?.count == 32,
              let t = value("t"), Base64URL.decode(t)?.count == 16
        else { return nil }
        hostId = h
        hostPub = k
        hostName = value("n") ?? "Mac"
        routes = (value("a") ?? "").split(separator: ",").map(String.init).filter { !$0.isEmpty }
        token = t
    }

    public init?(string: String) {
        // The query's `+` is a space (form encoding, as the host's URLSearchParams writes it).
        guard let url = URL(string: string) else { return nil }
        guard var link = PairLink(url: url) else { return nil }
        if let n = URLComponents(string: string)?.percentEncodedQueryItems?.first(where: { $0.name == "n" })?.value {
            link = link.with(hostName: n.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? link.hostName)
        }
        self = link
    }

    private init(hostId: String, hostPub: String, hostName: String, routes: [String], token: String) {
        self.hostId = hostId
        self.hostPub = hostPub
        self.hostName = hostName
        self.routes = routes
        self.token = token
    }

    private func with(hostName: String) -> PairLink {
        PairLink(hostId: hostId, hostPub: hostPub, hostName: hostName, routes: routes, token: token)
    }
}

/// Pairing v2's cryptography (iPhone spec §5.2, §6.2), the phone's side. Every input is the
/// base64url text that travels on the wire.
public enum PairingCrypto {
    /// `SHA-256(clientNonce text)`, base64url: sent in `hello`.
    public static func commit(clientNonce: String) -> String {
        Base64URL.encode(Data(SHA256.hash(data: Data(clientNonce.utf8))))
    }

    /// The 6-digit code: `SHA-256("aftermath-pair-v2" ‖ alg ‖ hostPub ‖ devicePub ‖ pushKexPub ‖
    /// hostPushKexPub ‖ hostNonce ‖ clientNonce)` as a big-endian integer mod 10^6, zero-padded.
    public static func code(hostPub: String, devicePub: String, pushKexPub: String, hostPushKexPub: String, hostNonce: String, clientNonce: String) -> String {
        let digest = Array(SHA256.hash(data: Wire.join([Wire.pairContextV2, "p256", hostPub, devicePub, pushKexPub, hostPushKexPub, hostNonce, clientNonce])))
        // Big-endian mod 10^6, one byte at a time (fits in UInt64: r < 10^6, r*256+255 < 2^64).
        var r: UInt64 = 0
        for byte in digest { r = (r * 256 + UInt64(byte)) % 1_000_000 }
        let text = String(r)
        return String(repeating: "0", count: Wire.pairCodeDigits - text.count) + text
    }

    /// `base64url(HMAC-SHA256(token bytes, "aftermath-pair-v2-qr" ‖ hostId ‖ alg ‖ devicePub ‖ pushKexPub))`.
    public static func qrMac(token: String, hostId: String, devicePub: String, pushKexPub: String) -> String? {
        guard let key = Base64URL.decode(token) else { return nil }
        let mac = HMAC<SHA256>.authenticationCode(for: Wire.join([Wire.pairQRContext, hostId, "p256", devicePub, pushKexPub]), using: SymmetricKey(data: key))
        return Base64URL.encode(Data(mac))
    }

    /// `HKDF-SHA256(ECDH(own, peer), salt = hostNonce ‖ clientNonce bytes, info = "aftermath-push-v1" ‖ hostId ‖ deviceId)`.
    public static func pushKey(own: P256.KeyAgreement.PrivateKey, peerPub: String, hostNonce: String, clientNonce: String, hostId: String, deviceId: String) throws -> SymmetricKey {
        guard let peer = Base64URL.decode(peerPub), let hn = Base64URL.decode(hostNonce), let cn = Base64URL.decode(clientNonce) else {
            throw PairingError.malformed
        }
        let shared = try own.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: peer))
        return shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: hn + cn, sharedInfo: Wire.join([Wire.pushKeyContext, hostId, deviceId]), outputByteCount: 32)
    }
}

public enum PairingError: Error, Equatable {
    case malformed
    case hostKeyMismatch
    case refused(String)
    case closed
}

/// The `/pair` v2 conversation, as pure steps (the socket lives in the app). Usage: send
/// `hello`, feed the host's reply to `receiveHostHello`, send `reveal`, show `code`; then send
/// `confirm` or `reject`; feed the final message to `receiveEnd`.
public final class PhonePairing {
    public let link: PairLink
    public let deviceKey: any DeviceKey
    public let deviceName: String
    public let appVersion: String
    public let pushKex: P256.KeyAgreement.PrivateKey
    let clientNonce: String
    public private(set) var hostNonce: String?
    public private(set) var hostPushKexPub: String?
    public private(set) var code: String?

    public init(link: PairLink, deviceKey: any DeviceKey, deviceName: String, appVersion: String, pushKex: P256.KeyAgreement.PrivateKey = .init(), clientNonce: Data = Random.bytes(Wire.pairNonceBytes)) {
        self.link = link
        self.deviceKey = deviceKey
        self.deviceName = deviceName
        self.appVersion = appVersion
        self.pushKex = pushKex
        self.clientNonce = Base64URL.encode(clientNonce)
    }

    public var pushKexPub: String { Base64URL.encode(pushKex.publicKey.x963Representation) }

    public func hello() -> [String: Any] {
        var m: [String: Any] = [
            "v": Wire.pairProtocolVersion,
            "deviceName": deviceName,
            "appVersion": appVersion,
            "deviceKind": "phone",
            "devicePubAlg": "p256",
            "devicePub": deviceKey.publicKeyText,
            "pushKexPub": pushKexPub,
            "commit": PairingCrypto.commit(clientNonce: clientNonce),
        ]
        if let mac = PairingCrypto.qrMac(token: link.token, hostId: link.hostId, devicePub: deviceKey.publicKeyText, pushKexPub: pushKexPub) { m["qrMac"] = mac }
        return m
    }

    /// Step 2. A host key other than the QR's pinned one ends the pairing.
    public func receiveHostHello(_ m: [String: Any]) throws {
        if let refused = m["refused"] as? String { throw PairingError.refused(refused) }
        guard let hostId = m["hostId"] as? String, let hostPub = m["hostPub"] as? String,
              let hostNonce = m["hostNonce"] as? String, Base64URL.decode(hostNonce)?.count == Wire.pairNonceBytes,
              let hostPushKexPub = m["hostPushKexPub"] as? String, Base64URL.decode(hostPushKexPub)?.count == 65
        else { throw PairingError.malformed }
        guard hostId == link.hostId, hostPub == link.hostPub else { throw PairingError.hostKeyMismatch }
        self.hostNonce = hostNonce
        self.hostPushKexPub = hostPushKexPub
        code = PairingCrypto.code(hostPub: hostPub, devicePub: deviceKey.publicKeyText, pushKexPub: pushKexPub, hostPushKexPub: hostPushKexPub, hostNonce: hostNonce, clientNonce: clientNonce)
    }

    public func reveal() -> [String: Any] { ["clientNonce": clientNonce] }
    public static let confirm: [String: Any] = ["confirm": "match"]
    public static let reject: [String: Any] = ["reject": "mismatch"]

    public struct Paired: Sendable {
        public let deviceId: String
        public let owner: Bool
        public let pushKey: SymmetricKey
    }

    /// Step 6: paired (and the push key derived) or refused.
    public func receiveEnd(_ m: [String: Any]) throws -> Paired {
        if let refused = m["refused"] as? String { throw PairingError.refused(refused) }
        guard m["paired"] as? Bool == true, let deviceId = m["deviceId"] as? String,
              let hostNonce, let hostPushKexPub
        else { throw PairingError.malformed }
        let key = try PairingCrypto.pushKey(own: pushKex, peerPub: hostPushKexPub, hostNonce: hostNonce, clientNonce: clientNonce, hostId: link.hostId, deviceId: deviceId)
        return Paired(deviceId: deviceId, owner: m["pairedAs"] as? String == "owner", pushKey: key)
    }
}
