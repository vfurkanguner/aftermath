import CryptoKit
import Foundation

/// What a push carries for the phone only (iPhone spec §6.3): `e` = base64url(nonce ‖ ciphertext ‖
/// tag), AES-256-GCM with the device's push key, AAD = the device id. The Notification Service
/// Extension opens it; it must stay dependency-free and small.
public struct PushMessage: Codable, Equatable, Sendable {
    public let v: Int
    public let kind: String
    public let hostId: String
    public let hostName: String?
    public let projectName: String?
    public let threadId: String?
    public let threadTitle: String?
    public let cardId: String?
    public let requestId: String?
    /// `question` / `plan` (iPhone M4): an approval that needs the app, so no Approve / Deny.
    public let asks: String?
    public let title: String
    public let body: String
    public let ts: Double
}

public enum PushEnvelope {
    public static func open(_ sealed: String, key: SymmetricKey, deviceId: String) throws -> PushMessage {
        try JSONDecoder().decode(PushMessage.self, from: plaintext(sealed, key: key, deviceId: deviceId))
    }

    static func plaintext(_ sealed: String, key: SymmetricKey, deviceId: String) throws -> Data {
        guard let raw = Base64URL.decode(sealed), raw.count > 12 + 16 else { throw PairingError.malformed }
        let box = try AES.GCM.SealedBox(combined: raw)
        return try AES.GCM.open(box, using: key, authenticating: Data(deviceId.utf8))
    }
}
