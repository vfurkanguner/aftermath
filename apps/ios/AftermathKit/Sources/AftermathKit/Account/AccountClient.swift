import Foundation

/// One HTTP exchange: `URLSession` in the app, a fake Worker in tests.
public protocol HTTPExchange: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionExchange: HTTPExchange {
    let session: URLSession

    /// Ephemeral: no cookies or cache hold anything of a sign-in.
    public init(session: URLSession = URLSession(configuration: .ephemeral)) { self.session = session }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw AccountError.badAnswer }
        return (data, http)
    }
}

/// The Worker's endpoints this app uses: `/token` (code + PKCE, Apple ID token, refresh),
/// `/revoke`, and the directory's Mac list. Stateless; `AccountService` keeps the session.
public struct AccountClient: Sendable {
    /// `APPLE_ID_TOKEN_GRANT`.
    public static let appleGrant = "urn:aftermath:params:oauth:grant-type:apple-id-token"
    public static let timeout: TimeInterval = 20

    public let config: AccountConfig
    let http: HTTPExchange
    let now: @Sendable () -> Date

    public init(config: AccountConfig, http: HTTPExchange = URLSessionExchange(), now: @escaping @Sendable () -> Date = { Date() }) {
        self.config = config
        self.http = http
        self.now = now
    }

    /// Google or email: the code from the callback, with this sign-in's verifier and nonce.
    public func exchange(code: String, request: AuthorizeRequest) async throws -> AccountSession {
        let data = try await token([
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": AccountConfig.redirectURI,
            "code_verifier": request.pkce.verifier,
            "client_id": AccountConfig.clientId,
        ])
        return try AccountSession.from(tokenResponse: data, config: config, now: now(), nonce: request.nonce)
    }

    /// Native Sign in with Apple: Apple's ID token and the raw nonce whose hash it carries.
    public func signInWithApple(idToken: String, nonce: AppleNonce) async throws -> AccountSession {
        let data = try await token([
            "grant_type": Self.appleGrant,
            "id_token": idToken,
            "nonce": nonce.raw,
            "client_id": AccountConfig.clientId,
        ])
        return try AccountSession.from(tokenResponse: data, config: config, now: now())
    }

    /// The next tokens (the refresh token rotates). `signedOut` when the Worker refuses it.
    public func refresh(_ session: AccountSession) async throws -> AccountSession {
        let data = try await token([
            "grant_type": "refresh_token",
            "refresh_token": session.refreshToken,
            "client_id": AccountConfig.clientId,
        ])
        return try AccountSession.from(tokenResponse: data, config: config, now: now(), sameSubAs: session.sub)
    }

    /// Ends the refresh token's whole line at the Worker (RFC 7009). Best effort: signing out here
    /// never waits on it succeeding.
    public func revoke(refreshToken: String) async {
        let request = Self.form(config.revokeURL, ["token": refreshToken, "token_type_hint": "refresh_token", "client_id": AccountConfig.clientId])
        _ = try? await http.send(request)
    }

    /// The account's Macs (`GET /directory/macs`). `unauthorized` when the access token is refused.
    public func macs(accessToken: String) async throws -> [DirectoryMac] {
        var request = URLRequest(url: config.directoryURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        if response.statusCode == 401 { throw AccountError.unauthorized }
        guard response.statusCode == 200 else { throw AccountError.refused("the Mac list answered \(response.statusCode)") }
        return try MacDirectory.parse(data, allowEmptyRoutes: true)
    }

    /// AFT-546: a one-minute ticket for `hostId`'s relay room (`POST /relay/ticket`, role client).
    /// Nil when the Worker refuses it (not this account's Mac, nor one it listed); `unauthorized` when
    /// the access token is refused.
    public func relayTicket(accessToken: String, hostId: String) async throws -> RelayTicket? {
        var request = URLRequest(url: config.endpoint("/relay/ticket"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["hostId": hostId, "role": "client"])
        let (data, response) = try await send(request)
        if response.statusCode == 401 { throw AccountError.unauthorized }
        guard response.statusCode == 200 else { return nil }
        return RelayTicket.parse(data)
    }

    /// A token that admits this iPhone to one cloud host (`POST /host-token`): good for `hostId` and for
    /// the Noise static `nonce` names only, so the host it is shown to cannot use it anywhere else.
    public func hostToken(accessToken: String, hostId: String, nonce: String) async throws -> String {
        var request = URLRequest(url: config.endpoint("/host-token"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["hostId": hostId, "nonce": nonce])
        let (data, response) = try await send(request)
        if response.statusCode == 401 { throw AccountError.unauthorized }
        guard response.statusCode == 200, let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let token = m["token"] as? String, !token.isEmpty
        else { throw AccountError.badAnswer }
        return token
    }

    /// The account's cloud hosts and whether each is up (`GET /cloud/hosts`). Reading wakes none.
    public func cloudHosts(accessToken: String) async throws -> [CloudHost] {
        var request = URLRequest(url: config.endpoint("/cloud/hosts"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        if response.statusCode == 401 { throw AccountError.unauthorized }
        guard response.statusCode == 200 else { throw AccountError.refused("the cloud hosts answered \(response.statusCode)") }
        return try CloudHost.list(data)
    }

    /// Wakes a cloud host (`POST /cloud/hosts/<id>/wake`); the answer comes at once, mostly "waking".
    /// `WakeFailure` when it is held or not this account's to wake.
    public func wakeCloudHost(accessToken: String, hostId: String) async throws -> CloudHost {
        // The Worker's `HOST_PATH`: anything else is no cloud host's id.
        guard hostId.range(of: "^[A-Za-z0-9_-]{8,64}$", options: .regularExpression) != nil else { throw WakeFailure.notAllowed }
        var request = URLRequest(url: config.endpoint("/cloud/hosts/\(hostId)/wake"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        switch response.statusCode {
        case 200: return try CloudHost.one(data)
        case 401: throw AccountError.unauthorized
        case 402:
            let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            switch m?["error"] as? String {
            case "no_hours_left": throw WakeFailure.held(.hours)
            case "package_needed": throw WakeFailure.held(.package)
            default: throw WakeFailure.held(.other)
            }
        case 403, 404: throw WakeFailure.notAllowed
        default: throw WakeFailure.failed
        }
    }

    /// Registers this iPhone's APNs token with the Worker (`POST /push/devices`) under the account,
    /// with the hosts it is paired to: Macs of the account (or a paired Mac) push through the
    /// Worker, which holds the APNs key. `unauthorized` when the access token is refused.
    public func registerPush(accessToken: String, token: Data, hostIds: [String]) async throws {
        var request = URLRequest(url: config.pushDevicesURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["token": Self.hex(token), "hostIds": Array(Set(hostIds)).sorted()])
        let (_, response) = try await send(request)
        if response.statusCode == 401 { throw AccountError.unauthorized }
        guard response.statusCode == 200 else { throw AccountError.refused("push registration answered \(response.statusCode)") }
    }

    /// Confirms this iPhone holds the token (`POST /push/devices/verify`): the code arrived by the
    /// Worker's silent push (`PushChallenge.key`). Until then no Mac can push to it through the Worker.
    public func verifyPush(accessToken: String, token: Data, code: String) async throws {
        var request = URLRequest(url: config.pushVerifyURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["token": Self.hex(token), "code": code])
        let (_, response) = try await send(request)
        if response.statusCode == 401 { throw AccountError.unauthorized }
        guard response.statusCode == 200 else { throw AccountError.refused("push confirmation answered \(response.statusCode)") }
    }

    /// Removes this iPhone's token from the account at the Worker (`DELETE /push/devices`), best
    /// effort: on sign-out, so the account's Macs stop reaching this phone.
    public func unregisterPush(accessToken: String, token: Data) async {
        var request = URLRequest(url: config.pushDevicesURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = "DELETE"
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["token": Self.hex(token)])
        _ = try? await send(request)
    }

    /// An APNs token as the Worker takes it: lowercase hex.
    static func hex(_ token: Data) -> String { token.map { String(format: "%02x", $0) }.joined() }

    /// Which ways to sign in the Worker offers (its discovery's `aftermath_providers`, and whether
    /// native Sign in with Apple's grant is set up). A provider with missing secrets is not offered.
    public func offered() async throws -> AccountOffer {
        var request = URLRequest(url: config.endpoint("/.well-known/openid-configuration"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        guard response.statusCode == 200 else { throw AccountError.offline("the sign-in server answered \(response.statusCode)") }
        return try AccountOffer.parse(data, config: config)
    }

    // MARK: plumbing

    func token(_ fields: [String: String]) async throws -> Data {
        let (data, response) = try await send(Self.form(config.tokenURL, fields))
        if response.statusCode == 200 { return data }
        let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let error = m?["error"] as? String
        if error == "invalid_grant", fields["grant_type"] == "refresh_token" { throw AccountError.signedOut }
        let words = (m?["error_description"] as? String) ?? error ?? "HTTP \(response.statusCode)"
        if response.statusCode == 429 || response.statusCode >= 500 { throw AccountError.offline(words) }
        throw AccountError.refused(words)
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await http.send(request)
        } catch let e as AccountError {
            throw e
        } catch {
            throw AccountError.offline(error.localizedDescription)
        }
    }

    /// An `application/x-www-form-urlencoded` POST, every value percent-encoded.
    static func form(_ url: URL, _ fields: [String: String]) -> URLRequest {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data(formBody(fields).utf8)
        return request
    }

    static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    static func formBody(_ fields: [String: String]) -> String {
        fields.sorted { $0.key < $1.key }
            .map { "\($0.key.addingPercentEncoding(withAllowedCharacters: unreserved)!)=\($0.value.addingPercentEncoding(withAllowedCharacters: unreserved)!)" }
            .joined(separator: "&")
    }
}
