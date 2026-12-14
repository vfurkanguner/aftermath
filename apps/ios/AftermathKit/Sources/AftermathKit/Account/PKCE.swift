import CryptoKit
import Foundation

/// PKCE (RFC 7636), S256 only, as the Worker requires.
public struct PKCE: Equatable, Sendable {
    /// 43 characters of base64url (32 random bytes): inside the Worker's `[A-Za-z0-9._~-]{43,128}`.
    public let verifier: String
    public let challenge: String

    public init(verifier: String = Base64URL.encode(Random.bytes(32))) {
        self.verifier = verifier
        challenge = Self.challenge(for: verifier)
    }

    /// `base64url(SHA-256(ASCII(verifier)))`: 43 characters.
    public static func challenge(for verifier: String) -> String {
        Base64URL.encode(Data(SHA256.hash(data: Data(verifier.utf8))))
    }
}

/// One web sign-in (Google, email, or Apple on the web): what goes to `/authorize`, and what the
/// callback and the ID token must give back (`state`, `nonce`).
public struct AuthorizeRequest: Equatable, Sendable {
    public let pkce: PKCE
    public let state: String
    public let nonce: String
    public let provider: AccountProvider?

    public init(provider: AccountProvider?, pkce: PKCE = PKCE(), state: String = Base64URL.encode(Random.bytes(16)), nonce: String = Base64URL.encode(Random.bytes(16))) {
        self.pkce = pkce
        self.state = state
        self.nonce = nonce
        self.provider = provider
    }

    public func url(_ config: AccountConfig) -> URL {
        var c = URLComponents(url: config.authorizeURL, resolvingAgainstBaseURL: false)!
        var items = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: AccountConfig.clientId),
            URLQueryItem(name: "redirect_uri", value: AccountConfig.redirectURI),
            URLQueryItem(name: "scope", value: AccountConfig.scope),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "nonce", value: nonce),
            URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
        ]
        if let provider { items.append(URLQueryItem(name: "provider", value: provider.rawValue)) }
        c.queryItems = items
        return c.url!
    }

    /// The authorization code from the redirect back to the app. The redirect must be ours, carry
    /// this request's `state` and, when present, the Worker as `iss` (RFC 9207).
    public func code(from callback: URL, config: AccountConfig) throws -> String {
        guard callback.scheme == AccountConfig.callbackScheme, callback.host == "auth", callback.path == "/callback",
              let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems
        else { throw AccountError.badAnswer }
        func value(_ name: String) -> String? { items.first(where: { $0.name == name })?.value }
        guard value("state") == state else { throw AccountError.stateMismatch }
        if let iss = value("iss"), iss != config.issuer { throw AccountError.stateMismatch }
        if let error = value("error") {
            if error == "access_denied" { throw AccountError.cancelled }
            throw AccountError.refused(value("error_description") ?? error)
        }
        guard let code = value("code"), !code.isEmpty else { throw AccountError.badAnswer }
        return code
    }
}

/// Native Sign in with Apple: the raw nonce goes to the Worker; Apple gets its SHA-256 (hex), and
/// the Worker checks the Apple ID token carries it.
public struct AppleNonce: Equatable, Sendable {
    public let raw: String

    public init(raw: String = Base64URL.encode(Random.bytes(32))) { self.raw = raw }

    /// What `ASAuthorizationAppleIDRequest.nonce` gets: lowercase hex SHA-256 of the raw nonce.
    public var hashed: String {
        SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
