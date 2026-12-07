import CryptoKit
import Foundation

/// Wire strings and sizes shared with `packages/contracts/src/remote.ts`. They must match it
/// byte for byte; the cross-language vectors check them.
public enum Wire {
    public static let hostProofContext = "aftermath-host-v1"
    public static let requestSigContext = "aftermath-req-v1"
    public static let pairContextV2 = "aftermath-pair-v2"
    public static let pairQRContext = "aftermath-pair-v2-qr"
    public static let pushKeyContext = "aftermath-push-v1"
    public static let separator = "\n"
    public static let headerDevice = "Aftermath-Device"
    public static let headerTs = "Aftermath-Ts"
    public static let headerNonce = "Aftermath-Nonce"
    public static let headerSig = "Aftermath-Sig"
    public static let helloPath = "/hello"
    public static let pairPath = "/pair"
    public static let rpcPath = "/rpc"
    /// `UNPAIR_PATH`: a signed `POST` ends this device on the host (`204`).
    public static let unpairPath = "/unpair"
    /// `HEADER_REFUSAL` / `REFUSAL_UNPAIRED`: a `401` that says the device's pairing already ended.
    public static let headerRefusal = "Aftermath-Refusal"
    public static let refusalUnpaired = "unpaired"
    /// `FILES_PATH` and `FILE_CAP_PARAM` (`packages/contracts/src/media.ts`).
    public static let filesPath = "/files"
    public static let fileCapParam = "cap"
    public static let pairProtocolVersion = 2
    public static let pairCodeDigits = 6
    public static let pairNonceBytes = 32
    public static let requestNonceBytes = 16
    /// The contract major this build speaks (spec §3): a host on another major is not dialed.
    public static let contractMajor = 1

    static func join(_ fields: [String]) -> Data {
        Data(fields.joined(separator: separator).utf8)
    }
}

public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Canonical, unpadded base64url only (as the host checks); nil otherwise.
    public static func decode(_ text: String) -> Data? {
        guard !text.isEmpty, text.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let pad = (4 - base64.count % 4) % 4
        if pad == 3 { return nil }
        base64 += String(repeating: "=", count: pad)
        guard let data = Data(base64Encoded: base64), encode(data) == text else { return nil }
        return data
    }
}

public enum Random {
    public static func bytes(_ count: Int) -> Data {
        var data = Data(count: count)
        let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
        precondition(status == errSecSuccess, "no system randomness")
        return data
    }
}

/// The bytes every signed request covers: `aftermath-req-v1 ‖ hostId ‖ method ‖ path+query ‖ ts ‖ nonce`.
public func canonicalRequest(hostId: String, method: String, pathAndQuery: String, ts: String, nonce: String) -> Data {
    Wire.join([Wire.requestSigContext, hostId, method, pathAndQuery, ts, nonce])
}

/// `GET /hello?c=` answers the host's Ed25519 signature over `aftermath-host-v1 ‖ hostId ‖ c`.
public enum HostProof {
    public static func verify(hostPub: String, hostId: String, challenge: String, sig: String) -> Bool {
        guard let pubBytes = Base64URL.decode(hostPub), let sigBytes = Base64URL.decode(sig),
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pubBytes)
        else { return false }
        return key.isValidSignature(sigBytes, for: Wire.join([Wire.hostProofContext, hostId, challenge]))
    }
}
