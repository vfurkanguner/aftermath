import Foundation

/// The signed-in account on this iPhone: keeps the session in the Keychain, refreshes it (on
/// launch, and before a token runs out) and signs out. One refresh at a time: the refresh token
/// rotates, and sending a used one twice makes the Worker end the whole line.
public actor AccountService {
    /// A token with less than this left is refreshed before use.
    public static let accessMargin: TimeInterval = 60
    /// The Mac checks the ID token's expiry when it admits the phone: leave room for the dial.
    public static let idMargin: TimeInterval = 120

    public nonisolated let config: AccountConfig
    let client: AccountClient
    let store: AccountTokenStore
    let now: @Sendable () -> Date
    public private(set) var session: AccountSession?
    var refreshing: Task<AccountSession?, Error>?

    public init(client: AccountClient, store: AccountTokenStore, now: @escaping @Sendable () -> Date = { Date() }) {
        config = client.config
        self.client = client
        self.store = store
        self.now = now
        session = store.load(issuer: client.config.issuer)
    }

    /// A finished sign-in: kept, replacing any earlier account's session.
    public func signedIn(_ new: AccountSession) throws {
        try store.save(new)
        session = new
    }

    /// Refreshes now (on launch). Nil when signed out, or when the Worker ended the session (then
    /// it is cleared). A network failure keeps the session and throws.
    @discardableResult
    public func refresh() async throws -> AccountSession? {
        if let refreshing { return try await refreshing.value }
        guard let current = session else { return nil }
        let task = Task { try await self.rotate(current) }
        refreshing = task
        defer { if refreshing == task { refreshing = nil } }
        return try await task.value
    }

    func rotate(_ current: AccountSession) async throws -> AccountSession? {
        do {
            let next = try await client.refresh(current)
            // Signed out (or into another account) while this ran: drop what came back.
            guard session?.refreshToken == current.refreshToken else { return session }
            try store.save(next)
            session = next
            return next
        } catch AccountError.signedOut {
            if session?.refreshToken == current.refreshToken { clear() }
            return nil
        }
    }

    /// An access token good for at least `accessMargin`.
    public func accessToken() async throws -> String {
        guard let s = session else { throw AccountError.signedOut }
        if s.accessExpiresAt.timeIntervalSince(now()) > Self.accessMargin { return s.accessToken }
        guard let next = try await refresh() else { throw AccountError.signedOut }
        return next.accessToken
    }

    /// An ID token good for at least `idMargin` (the Mac admits the phone with it).
    public func idToken() async throws -> String {
        guard let s = session else { throw AccountError.signedOut }
        if s.idExpiresAt.timeIntervalSince(now()) > Self.idMargin { return s.idToken }
        guard let next = try await refresh() else { throw AccountError.signedOut }
        return next.idToken
    }

    /// The account's Macs; a refused access token is refreshed once.
    public func macs() async throws -> [DirectoryMac] {
        do {
            return try await client.macs(accessToken: try await accessToken())
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { throw AccountError.signedOut }
            return try await client.macs(accessToken: next.accessToken)
        }
    }

    /// AFT-546: a relay ticket for `hostId` (nil when signed out or refused).
    public func relayTicket(hostId: String) async throws -> RelayTicket? {
        guard session != nil else { return nil }
        do {
            return try await client.relayTicket(accessToken: try await accessToken(), hostId: hostId)
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { return nil }
            return try await client.relayTicket(accessToken: next.accessToken, hostId: hostId)
        }
    }

    /// What admits this iPhone to the cloud host `hostId` (`AccountClient.hostToken`); a refused access token is refreshed once.
    public func hostToken(hostId: String, nonce: String) async throws -> String {
        do {
            return try await client.hostToken(accessToken: try await accessToken(), hostId: hostId, nonce: nonce)
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { throw AccountError.signedOut }
            return try await client.hostToken(accessToken: next.accessToken, hostId: hostId, nonce: nonce)
        }
    }

    /// The account's cloud hosts; a refused access token is refreshed once.
    public func cloudHosts() async throws -> [CloudHost] {
        do {
            return try await client.cloudHosts(accessToken: try await accessToken())
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { throw AccountError.signedOut }
            return try await client.cloudHosts(accessToken: next.accessToken)
        }
    }

    /// Wakes a cloud host (`AccountClient.wakeCloudHost`); a refused access token is refreshed once.
    public func wakeCloudHost(_ hostId: String) async throws -> CloudHost {
        do {
            return try await client.wakeCloudHost(accessToken: try await accessToken(), hostId: hostId)
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { throw AccountError.signedOut }
            return try await client.wakeCloudHost(accessToken: next.accessToken, hostId: hostId)
        }
    }

    /// Registers this iPhone's APNs token with the Worker (AFT-552); a refused access token is refreshed once.
    public func registerPush(token: Data, hostIds: [String]) async throws {
        do {
            try await client.registerPush(accessToken: try await accessToken(), token: token, hostIds: hostIds)
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { throw AccountError.signedOut }
            try await client.registerPush(accessToken: next.accessToken, token: token, hostIds: hostIds)
        }
    }

    /// Posts back the code the Worker's silent push carried; a refused access token is refreshed once.
    public func verifyPush(token: Data, code: String) async throws {
        do {
            try await client.verifyPush(accessToken: try await accessToken(), token: token, code: code)
        } catch AccountError.unauthorized {
            guard let next = try await refresh() else { throw AccountError.signedOut }
            try await client.verifyPush(accessToken: next.accessToken, token: token, code: code)
        }
    }

    /// Signs out here at once, then (best effort) removes `pushToken` from the account at the
    /// Worker, so its Macs stop reaching this phone, and revokes the refresh token's line.
    public func signOut(pushToken: Data? = nil) async {
        guard let s = session else { return }
        // The access token is taken before the session is dropped: unregistering needs it. A
        // refresh rotates the refresh token, so the one revoked is the newest.
        var access: String?
        if pushToken != nil {
            access = s.accessExpiresAt.timeIntervalSince(now()) > Self.accessMargin ? s.accessToken : (try? await refresh())?.accessToken
        }
        let latest = session ?? s
        clear()
        if let pushToken, let access { await client.unregisterPush(accessToken: access, token: pushToken) }
        await client.revoke(refreshToken: latest.refreshToken)
    }

    func clear() {
        refreshing = nil
        session = nil
        store.clear()
    }
}
