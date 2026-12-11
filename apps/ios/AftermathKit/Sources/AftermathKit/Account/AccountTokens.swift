import Foundation

/// Why an account step did not work.
public enum AccountError: Error, Equatable, Sendable {
    /// This build has no auth Worker.
    case notConfigured
    /// The person closed the sign-in.
    case cancelled
    /// The callback's `state` or `iss` is not this sign-in's.
    case stateMismatch
    /// The refresh token is no longer good (revoked, expired, reused): signed out.
    case signedOut
    /// The access token was refused (the caller refreshes once).
    case unauthorized
    /// The Worker could not be reached.
    case offline(String)
    /// The Worker said no, with its words.
    case refused(String)
    /// An answer this app does not understand.
    case badAnswer

    public var message: String {
        switch self {
        case .notConfigured: return "Account sign-in isn't set up in this build."
        case .cancelled: return "Sign-in was cancelled."
        case .stateMismatch: return "That sign-in didn't come from this iPhone. Try again."
        case .signedOut: return "You're signed out. Sign in again."
        case .unauthorized: return "Your sign-in has ended. Sign in again."
        case let .offline(why): return "Can't reach the sign-in server. \(why)"
        case let .refused(why): return "Sign-in failed: \(why)"
        case .badAnswer: return "Unexpected answer from the sign-in server."
        }
    }
}

/// The claims of a JWT, read without checking its signature: the app only reads who it is for and
/// when it ends (the Mac checks the signature against the Worker's keys when admitting the phone).
public enum JWTClaims {
    public static func decode(_ jwt: String) -> [String: Any]? {
        let parts = jwt.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        var b64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b64 += String(repeating: "=", count: (4 - b64.count % 4) % 4)
        guard let data = Data(base64Encoded: b64) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

/// A signed-in account on this iPhone: the Worker's tokens and who they are for. Kept in the
/// Keychain (`AccountTokenStore`); never logged.
public struct AccountSession: Codable, Equatable, Sendable {
    /// The Worker that issued it: a build with another Worker does not use it.
    public let issuer: String
    /// The Aftermath account id (`sub`).
    public let sub: String
    public var email: String?
    public var idToken: String
    public var idExpiresAt: Date
    public var accessToken: String
    public var accessExpiresAt: Date
    /// Opaque, rotated on every use: the only long-lived secret.
    public var refreshToken: String

    public init(issuer: String, sub: String, email: String?, idToken: String, idExpiresAt: Date, accessToken: String, accessExpiresAt: Date, refreshToken: String) {
        self.issuer = issuer
        self.sub = sub
        self.email = email
        self.idToken = idToken
        self.idExpiresAt = idExpiresAt
        self.accessToken = accessToken
        self.accessExpiresAt = accessExpiresAt
        self.refreshToken = refreshToken
    }

    /// A `/token` answer, checked: the ID token is the Worker's, for this app, not expired, and
    /// carries `nonce` when one was sent; on a refresh, for the same account as before.
    public static func from(tokenResponse data: Data, config: AccountConfig, now: Date, nonce: String? = nil, sameSubAs previous: String? = nil) throws -> AccountSession {
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let idToken = m["id_token"] as? String, let accessToken = m["access_token"] as? String,
              let refreshToken = m["refresh_token"] as? String, !refreshToken.isEmpty,
              let claims = JWTClaims.decode(idToken),
              claims["iss"] as? String == config.issuer,
              claims["aud"] as? String == AccountConfig.clientId,
              let sub = claims["sub"] as? String, !sub.isEmpty,
              let exp = (claims["exp"] as? NSNumber)?.doubleValue
        else { throw AccountError.badAnswer }
        if let nonce, claims["nonce"] as? String != nonce { throw AccountError.stateMismatch }
        if let previous, previous != sub { throw AccountError.badAnswer }
        let idExpires = Date(timeIntervalSince1970: exp)
        guard idExpires > now else { throw AccountError.badAnswer }
        let expiresIn = (m["expires_in"] as? NSNumber)?.doubleValue ?? 3600
        return AccountSession(
            issuer: config.issuer, sub: sub, email: claims["email"] as? String,
            idToken: idToken, idExpiresAt: idExpires,
            accessToken: accessToken, accessExpiresAt: now.addingTimeInterval(expiresIn),
            refreshToken: refreshToken
        )
    }
}

/// The signed-in account in a `SecretStore` (the shared Keychain group in the app).
public final class AccountTokenStore: @unchecked Sendable {
    static let key = "account.v1"
    let store: SecretStore
    let lock = NSLock()

    public init(store: SecretStore) { self.store = store }

    /// The stored session if it is this Worker's; another Worker's (or an unreadable one) is dropped.
    public func load(issuer: String) -> AccountSession? {
        lock.withLock {
            guard let data = store.get(Self.key) else { return nil }
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .secondsSince1970
            guard let session = try? decoder.decode(AccountSession.self, from: data), session.issuer == issuer else {
                store.delete(Self.key)
                return nil
            }
            return session
        }
    }

    public func save(_ session: AccountSession) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let data = try encoder.encode(session)
        try lock.withLock { try store.set(Self.key, data) }
    }

    public func clear() {
        lock.withLock { store.delete(Self.key) }
    }
}
