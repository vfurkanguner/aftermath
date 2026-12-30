import CryptoKit
import Foundation

/*
 * Joining a Mac of the same account (spec 2026-12-11; the Mac's side is
 * `packages/server/src/remote/account-admission.ts`). The phone opens Noise IK to the Mac's static
 * from the directory, with a fresh static of its own, and message 1's payload (encrypted to the
 * Mac's static, bound to the phone's) carries its Worker ID token and what a QR pairing would:
 *
 *   { v: 1, idToken, deviceName, devicePub, pushKexPub, clientNonce }
 *
 * The Mac checks the token (issuer, audience `aftermath-ios`, expiry, same account as its own),
 * registers the phone's keys, and message 2's payload answers
 * `{ v: 1, deviceId, pairedAs, hostPushKexPub?, hostNonce? }`. A refusal drops the handshake.
 */

public enum AdmissionWire {
    public static let version = 1
}

/// Message 1's payload.
public struct AdmissionRequest: Equatable, Sendable {
    public let idToken: String
    public let deviceName: String
    /// The phone's P-256 signing key (65-byte point, base64url).
    public let devicePub: String
    public let pushKexPub: String
    public let clientNonce: String

    public init(idToken: String, deviceName: String, devicePub: String, pushKexPub: String, clientNonce: String) {
        self.idToken = idToken
        self.deviceName = deviceName
        self.devicePub = devicePub
        self.pushKexPub = pushKexPub
        self.clientNonce = clientNonce
    }

    /// The Mac's `PAIR_NAME_MAX`.
    public static let nameMax = 100

    public func payload() throws -> Data {
        var name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "iPhone" }
        // The Mac counts UTF-16 units (JavaScript's `length`), not characters: whole characters are
        // dropped until the name fits, so an emoji is never cut in half.
        while name.utf16.count > Self.nameMax { name.removeLast() }
        let m: [String: Any] = [
            "v": AdmissionWire.version,
            "idToken": idToken,
            "deviceName": name,
            "devicePub": devicePub,
            "pushKexPub": pushKexPub,
            "clientNonce": clientNonce,
        ]
        return try JSONSerialization.data(withJSONObject: m, options: [.sortedKeys])
    }
}

/// Message 2's payload.
public struct AdmissionReply: Equatable, Sendable {
    public let deviceId: String
    public let owner: Bool
    public let hostPushKexPub: String?
    public let hostNonce: String?

    public static func parse(_ data: Data) throws -> AdmissionReply {
        guard !data.isEmpty, let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              (m["v"] as? NSNumber)?.intValue == AdmissionWire.version,
              let deviceId = m["deviceId"] as? String, !deviceId.isEmpty
        else { throw AdmissionError.badAnswer }
        let kex = m["hostPushKexPub"] as? String
        let nonce = m["hostNonce"] as? String
        let push = kex.flatMap(Base64URL.decode)?.count == 65 && nonce.flatMap(Base64URL.decode)?.count == Wire.pairNonceBytes
        return AdmissionReply(deviceId: deviceId, owner: m["pairedAs"] as? String == "owner", hostPushKexPub: push ? kex : nil, hostNonce: push ? nonce : nil)
    }
}

public enum AdmissionError: Error, Equatable, Sendable {
    /// No route connected: the Mac is off, asleep, or not on this network or tailnet.
    case unreachable
    /// A route connected but the Mac dropped the handshake: not signed in with this account,
    /// this iPhone removed there, or the token was refused.
    case refused
    /// The directory row is unusable (no valid key or route).
    case badRow
    /// The Mac answered something this app does not understand.
    case badAnswer
}

/// Where a cloud host's admission token comes from (`AccountService.hostToken`).
public typealias HostTokens = @Sendable (_ hostId: String, _ nonce: String) async throws -> String

/// Admits this iPhone to one directory Mac. On success: the host to store (Noise only, pinned to
/// the directory's static) and its push key.
public struct AccountAdmission: Sendable {
    public static let connectTimeout: TimeInterval = 6
    public static let handshakeTimeout: TimeInterval = 10

    let dialer: StreamDialer
    let statics: NoiseStatics
    let deviceKey: any DeviceKey
    let deviceName: String

    /// AFT-546: with tickets (signed in), the Mac's relay room is tried after its own routes.
    let relayTickets: RelayTickets?
    /// A cloud host takes only a token made for it; the account's ID token never goes to one.
    let hostTokens: HostTokens?

    public init(dialer: StreamDialer = TCPDialer(), statics: NoiseStatics, deviceKey: any DeviceKey, deviceName: String, relayTickets: RelayTickets? = nil, hostTokens: HostTokens? = nil) {
        self.dialer = dialer
        self.relayTickets = relayTickets
        self.hostTokens = hostTokens
        self.statics = statics
        self.deviceKey = deviceKey
        self.deviceName = deviceName
    }

    public struct Admitted: Sendable {
        public let host: PairedHost
        public let pushKey: SymmetricKey?
    }

    /// Tries each route in order. A fresh static every time: an old one the Mac still knows would
    /// get it a plain session with no answer, and one it removed would never be let in.
    public func admit(_ mac: DirectoryMac, idToken: String, account: String) async throws -> Admitted {
        guard let rs = NoiseKeys.pubBytes(mac.noisePub), (!mac.routes.isEmpty || relayTickets != nil) else { throw AdmissionError.badRow }
        statics.forgetNoiseStatic(hostId: mac.hostId)
        let s = try statics.noiseStatic(hostId: mac.hostId)
        let pushKex = P256.KeyAgreement.PrivateKey()
        let clientNonce = Base64URL.encode(Random.bytes(Wire.pairNonceBytes))
        // A cloud host has no relay room.
        let cloud = mac.routes.contains(where: CloudRoute.isCloud)
        var token = idToken
        if cloud {
            guard let hostTokens else { throw AdmissionError.badRow }
            token = try await hostTokens(mac.hostId, Base64URL.encode(Data(SHA256.hash(data: s.publicKey.rawRepresentation))))
        }
        let request = AdmissionRequest(idToken: token, deviceName: deviceName, devicePub: deviceKey.publicKeyText, pushKexPub: Base64URL.encode(pushKex.publicKey.x963Representation), clientNonce: clientNonce)
        let payload = try request.payload()

        var refused = false
        // The relay carries only this Noise handshake and what follows it: ciphertext.
        let via: StreamDialer = relayTickets.map { RelayAwareDialer(base: dialer, hostId: mac.hostId, tickets: $0) } ?? dialer
        for route in mac.routes + (relayTickets == nil || cloud ? [] : [RelayRoute.route]) {
            if Task.isCancelled { throw CancellationError() }
            guard let c = URLComponents(string: "http://\(route)"), let host = c.host, let port = c.port.flatMap(UInt16.init(exactly:)) else { continue }
            let tcp: ByteStream
            do { tcp = try await via.connect(host: host, port: port, timeout: Self.connectTimeout) } catch { continue }
            let reply: Data
            let started = Date()
            do {
                let (stream, answer) = try await NoiseStream.initiate(tcp, prologue: Noise.prologue(hostId: mac.hostId), s: s, rs: rs, payload: payload, timeout: Self.handshakeTimeout)
                stream.close()
                reply = answer
            } catch {
                // A Mac that will not let this iPhone in drops the handshake at once; one that ran
                // out the whole timeout never answered (another service on a stale route, a Mac
                // asleep): that is unreachable, not a refusal.
                if Date().timeIntervalSince(started) < Self.handshakeTimeout * 0.9 { refused = true }
                continue
            }
            let answer = try AdmissionReply.parse(reply)
            var pushKey: SymmetricKey?
            if let kex = answer.hostPushKexPub, let nonce = answer.hostNonce {
                pushKey = try? PairingCrypto.pushKey(own: pushKex, peerPub: kex, hostNonce: nonce, clientNonce: clientNonce, hostId: mac.hostId, deviceId: answer.deviceId)
            }
            let paired = PairedHost(
                hostId: mac.hostId, hostPub: "", hostName: mac.name, deviceId: answer.deviceId,
                routes: mac.routes, lastGoodRoute: RelayRoute.isRelay(route) ? nil : route, owner: answer.owner,
                hostNoisePub: mac.noisePub, account: account
            )
            return Admitted(host: paired, pushKey: pushKey)
        }
        statics.forgetNoiseStatic(hostId: mac.hostId)
        throw refused ? AdmissionError.refused : AdmissionError.unreachable
    }
}
