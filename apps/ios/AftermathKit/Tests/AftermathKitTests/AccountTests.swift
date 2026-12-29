@testable import AftermathKit
import CryptoKit
import XCTest

// MARK: helpers

let testConfig = AccountConfig(text: "https://auth.example.com")!

/// An unsigned JWT with these claims (the app never checks the signature; the Mac does).
func fakeJWT(_ claims: [String: Any]) -> String {
    let header = Base64URL.encode(try! JSONSerialization.data(withJSONObject: ["alg": "ES256", "typ": "JWT"]))
    let body = Base64URL.encode(try! JSONSerialization.data(withJSONObject: claims))
    return "\(header).\(body).c2ln"
}

func idClaims(sub: String = "acct-1", exp: Date, nonce: String? = nil, aud: String = AccountConfig.clientId, iss: String = testConfig.issuer) -> [String: Any] {
    var c: [String: Any] = ["iss": iss, "aud": aud, "sub": sub, "email": "me@example.com", "email_verified": true, "exp": Int(exp.timeIntervalSince1970)]
    if let nonce { c["nonce"] = nonce }
    return c
}

func tokenBody(refresh: String, id: [String: Any], expiresIn: Int = 3600) -> Data {
    try! JSONSerialization.data(withJSONObject: [
        "id_token": fakeJWT(id), "access_token": "at-\(refresh)", "refresh_token": refresh,
        "token_type": "Bearer", "expires_in": expiresIn, "scope": "openid email directory",
    ])
}

/// A scripted Worker: answers each request with `handler`, recording what came.
final class FakeWorker: HTTPExchange, @unchecked Sendable {
    let lock = NSLock()
    private var _requests: [URLRequest] = []
    var requests: [URLRequest] { lock.withLock { _requests } }
    var handler: @Sendable (URLRequest) async throws -> (Int, Data)

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) { self.handler = handler }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.withLock { _requests.append(request) }
        let (status, data) = try await handler(request)
        return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
    }

    static func form(_ request: URLRequest) -> [String: String] {
        let text = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
        var out: [String: String] = [:]
        for pair in text.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1).map { String($0).removingPercentEncoding ?? "" }
            if kv.count == 2 { out[kv[0]] = kv[1] }
        }
        return out
    }
}

final class Clock: @unchecked Sendable {
    let lock = NSLock()
    var _now = Date(timeIntervalSince1970: 1_800_000_000)
    var now: Date { lock.withLock { _now } }
    func advance(_ s: TimeInterval) { lock.withLock { _now = _now.addingTimeInterval(s) } }
}

func session(refresh: String = "rt-0", now: Date, idLeft: TimeInterval = 600, accessLeft: TimeInterval = 3600, sub: String = "acct-1") -> AccountSession {
    AccountSession(issuer: testConfig.issuer, sub: sub, email: "me@example.com", idToken: fakeJWT(idClaims(sub: sub, exp: now.addingTimeInterval(idLeft))), idExpiresAt: now.addingTimeInterval(idLeft), accessToken: "at-\(refresh)", accessExpiresAt: now.addingTimeInterval(accessLeft), refreshToken: refresh)
}

// MARK: config and PKCE

final class AccountConfigTests: XCTestCase {
    func testWorkerURLFromBuildSettings() {
        XCTAssertEqual(AccountConfig(text: "https://auth.example.com/")?.issuer, "https://auth.example.com")
        XCTAssertEqual(AccountConfig(text: " https://Auth.Example.com:8443/some/path ")?.issuer, "https://auth.example.com:8443")
        XCTAssertEqual(AccountConfig(text: "http://127.0.0.1:8787")?.issuer, "http://127.0.0.1:8787")
        XCTAssertEqual(testConfig.tokenURL.absoluteString, "https://auth.example.com/token")
        XCTAssertEqual(testConfig.directoryURL.absoluteString, "https://auth.example.com/directory/macs")
    }

    func testOfferFollowsTheWorkersDiscovery() throws {
        let doc = #"{"issuer":"https://auth.example.com","aftermath_providers":["apple","google"],"grant_types_supported":["authorization_code","refresh_token"]}"#
        XCTAssertEqual(try AccountOffer.parse(Data(doc.utf8), config: testConfig), AccountOffer(providers: [.apple, .google], appleNative: false))
        let native = #"{"issuer":"https://auth.example.com","aftermath_providers":["google","email"],"grant_types_supported":["urn:aftermath:params:oauth:grant-type:apple-id-token"]}"#
        XCTAssertEqual(try AccountOffer.parse(Data(native.utf8), config: testConfig), AccountOffer(providers: [.google, .email], appleNative: true))
        XCTAssertThrowsError(try AccountOffer.parse(Data(#"{"issuer":"https://evil.example"}"#.utf8), config: testConfig))
    }

    func testUnsetOrUnsafeMeansNoAccountSignIn() {
        XCTAssertNil(AccountConfig(text: nil))
        XCTAssertNil(AccountConfig(text: ""))
        XCTAssertNil(AccountConfig(text: "$(AFTERMATH_AUTH_URL)"))
        XCTAssertNil(AccountConfig(text: "http://auth.example.com"), "plain http only on this machine")
        XCTAssertNil(AccountConfig(text: "auth.example.com"))
        XCTAssertNil(AccountConfig(text: "ftp://auth.example.com"))
    }

    func testTheBuildSettingDefaultsToAftermathsWorker() {
        XCTAssertEqual(AccountConfig.resolve(nil)?.issuer, "https://auth.getaftermath.co")
        XCTAssertEqual(AccountConfig.resolve("")?.issuer, "https://auth.getaftermath.co")
        XCTAssertEqual(AccountConfig.resolve(" $(AFTERMATH_AUTH_URL) ")?.issuer, "https://auth.getaftermath.co")
    }

    func testTheBuildSettingOverridesTheDefault() {
        XCTAssertEqual(AccountConfig.resolve("https://auth.example.com")?.issuer, "https://auth.example.com")
        XCTAssertEqual(AccountConfig.resolve("http://127.0.0.1:8787")?.issuer, "http://127.0.0.1:8787")
        XCTAssertNil(AccountConfig.resolve("none"), "none: QR pairing only")
        XCTAssertNil(AccountConfig.resolve(" NONE "))
        XCTAssertNil(AccountConfig.resolve("http://auth.example.com"), "an unsafe override is no sign-in, never the default")
    }
}

final class PKCETests: XCTestCase {
    func testRFC7636Vector() {
        let p = PKCE(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
        XCTAssertEqual(p.challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    func testFreshVerifiersFitTheWorkersRules() {
        let verifier = try! NSRegularExpression(pattern: "^[A-Za-z0-9._~-]{43,128}$")
        let challenge = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}$")
        var seen = Set<String>()
        for _ in 0 ..< 50 {
            let p = PKCE()
            XCTAssertNotNil(verifier.firstMatch(in: p.verifier, range: NSRange(p.verifier.startIndex..., in: p.verifier)))
            XCTAssertNotNil(challenge.firstMatch(in: p.challenge, range: NSRange(p.challenge.startIndex..., in: p.challenge)))
            XCTAssertEqual(p.challenge, PKCE.challenge(for: p.verifier))
            seen.insert(p.verifier)
        }
        XCTAssertEqual(seen.count, 50)
    }

    func testAuthorizeURLCarriesPKCEStateNonceAndProvider() throws {
        let r = AuthorizeRequest(provider: .google, pkce: PKCE(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), state: "st", nonce: "nn")
        let items = try XCTUnwrap(URLComponents(url: r.url(testConfig), resolvingAgainstBaseURL: false)?.queryItems)
        let q = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(r.url(testConfig).path, "/authorize")
        XCTAssertEqual(q["response_type"], "code")
        XCTAssertEqual(q["client_id"], "aftermath-ios")
        XCTAssertEqual(q["redirect_uri"], "aftermath://auth/callback")
        XCTAssertEqual(q["code_challenge"], "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        XCTAssertEqual(q["code_challenge_method"], "S256")
        XCTAssertEqual(q["state"], "st")
        XCTAssertEqual(q["nonce"], "nn")
        XCTAssertEqual(q["provider"], "google")
        XCTAssertTrue(q["scope"]!.split(separator: " ").contains("openid"))
        XCTAssertFalse(AuthorizeRequest(provider: nil).url(testConfig).query!.contains("provider="))
    }

    func testCallbackChecksStateAndIssuer() throws {
        let r = AuthorizeRequest(provider: .email, state: "st", nonce: "nn")
        let ok = URL(string: "aftermath://auth/callback?code=abc&state=st&iss=https%3A%2F%2Fauth.example.com")!
        XCTAssertEqual(try r.code(from: ok, config: testConfig), "abc")
        XCTAssertEqual(try r.code(from: URL(string: "aftermath://auth/callback?code=abc&state=st")!, config: testConfig), "abc")
        XCTAssertThrowsError(try r.code(from: URL(string: "aftermath://auth/callback?code=abc&state=other")!, config: testConfig)) { XCTAssertEqual($0 as? AccountError, .stateMismatch) }
        XCTAssertThrowsError(try r.code(from: URL(string: "aftermath://auth/callback?code=abc&state=st&iss=https%3A%2F%2Fevil.example")!, config: testConfig)) { XCTAssertEqual($0 as? AccountError, .stateMismatch) }
        XCTAssertThrowsError(try r.code(from: URL(string: "aftermath://auth/callback?error=access_denied&state=st")!, config: testConfig)) { XCTAssertEqual($0 as? AccountError, .cancelled) }
        XCTAssertThrowsError(try r.code(from: URL(string: "aftermath://auth/callback?error=invalid_request&error_description=nope&state=st")!, config: testConfig)) { XCTAssertEqual($0 as? AccountError, .refused("nope")) }
        XCTAssertThrowsError(try r.code(from: URL(string: "aftermath://pair?code=abc&state=st")!, config: testConfig)) { XCTAssertEqual($0 as? AccountError, .badAnswer) }
    }

    func testAppleNonceIsHexSHA256OfTheRawOne() {
        let n = AppleNonce(raw: "abc")
        XCTAssertEqual(n.hashed, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}

// MARK: tokens

final class AccountTokenTests: XCTestCase {
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    func testTokenAnswerIsChecked() throws {
        let good = tokenBody(refresh: "rt-1", id: idClaims(exp: now.addingTimeInterval(600), nonce: "nn"))
        let s = try AccountSession.from(tokenResponse: good, config: testConfig, now: now, nonce: "nn")
        XCTAssertEqual(s.sub, "acct-1")
        XCTAssertEqual(s.email, "me@example.com")
        XCTAssertEqual(s.refreshToken, "rt-1")
        XCTAssertEqual(s.accessExpiresAt, now.addingTimeInterval(3600))
        XCTAssertEqual(s.idExpiresAt, now.addingTimeInterval(600))

        func fails(_ data: Data, nonce: String? = nil, sameSub: String? = nil, _ want: AccountError) {
            XCTAssertThrowsError(try AccountSession.from(tokenResponse: data, config: testConfig, now: now, nonce: nonce, sameSubAs: sameSub)) { XCTAssertEqual($0 as? AccountError, want) }
        }
        fails(good, nonce: "other", .stateMismatch)
        fails(tokenBody(refresh: "r", id: idClaims(exp: now.addingTimeInterval(600), aud: "aftermath-desktop")), .badAnswer)
        fails(tokenBody(refresh: "r", id: idClaims(exp: now.addingTimeInterval(600), iss: "https://evil.example")), .badAnswer)
        fails(tokenBody(refresh: "r", id: idClaims(exp: now.addingTimeInterval(-1))), .badAnswer)
        fails(tokenBody(refresh: "r", id: idClaims(sub: "acct-2", exp: now.addingTimeInterval(600))), sameSub: "acct-1", .badAnswer)
        fails(Data("{}".utf8), .badAnswer)
    }

    func testStoreKeepsOneSessionPerWorker() throws {
        let mem = MemoryStore()
        let store = AccountTokenStore(store: mem)
        XCTAssertNil(store.load(issuer: testConfig.issuer))
        let s = session(now: now)
        try store.save(s)
        XCTAssertEqual(store.load(issuer: testConfig.issuer), s)
        XCTAssertEqual(AccountTokenStore(store: mem).load(issuer: testConfig.issuer), s, "survives a relaunch")
        // A build with another Worker drops it.
        XCTAssertNil(store.load(issuer: "https://other.example"))
        XCTAssertNil(mem.get(AccountTokenStore.key))
        try store.save(s)
        store.clear()
        XCTAssertNil(store.load(issuer: testConfig.issuer))
    }

    func testStoreDoesNotTouchHostsOrKeys() throws {
        let mem = MemoryStore()
        let hosts = HostStore(store: mem)
        try hosts.save(PairedHost(hostId: "h", hostPub: "p", hostName: "Mac", deviceId: "d", routes: ["10.0.0.2:1"], owner: true))
        let store = AccountTokenStore(store: mem)
        try store.save(session(now: now))
        store.clear()
        XCTAssertEqual(hosts.hosts().map(\.hostId), ["h"], "signing out keeps QR-paired hosts")
    }
}

// MARK: the service

final class AccountServiceTests: XCTestCase {
    func make(_ worker: FakeWorker, clock: Clock, stored: AccountSession?) throws -> (AccountService, AccountTokenStore) {
        let store = AccountTokenStore(store: MemoryStore())
        if let stored { try store.save(stored) }
        let client = AccountClient(config: testConfig, http: worker, now: { clock.now })
        return (AccountService(client: client, store: store, now: { clock.now }), store)
    }

    func testRefreshRotatesAndKeepsTheNewToken() async throws {
        let clock = Clock()
        let worker = FakeWorker { request in
            let f = FakeWorker.form(request)
            XCTAssertEqual(request.url?.path, "/token")
            XCTAssertEqual(f["grant_type"], "refresh_token")
            XCTAssertEqual(f["refresh_token"], "rt-0")
            XCTAssertEqual(f["client_id"], "aftermath-ios")
            return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600))))
        }
        let (service, store) = try make(worker, clock: clock, stored: session(now: clock.now))
        let next = try await service.refresh()
        XCTAssertEqual(next?.refreshToken, "rt-1")
        XCTAssertEqual(store.load(issuer: testConfig.issuer)?.refreshToken, "rt-1")
    }

    func testARefusedRefreshTokenSignsOut() async throws {
        let clock = Clock()
        let worker = FakeWorker { _ in (400, Data(#"{"error":"invalid_grant","error_description":"refresh_token is not valid"}"#.utf8)) }
        let (service, store) = try make(worker, clock: clock, stored: session(now: clock.now))
        let next = try await service.refresh()
        XCTAssertNil(next)
        let left = await service.session
        XCTAssertNil(left)
        XCTAssertNil(store.load(issuer: testConfig.issuer))
    }

    func testOfflineKeepsTheSession() async throws {
        let clock = Clock()
        let worker = FakeWorker { _ in throw URLError(.notConnectedToInternet) }
        let (service, store) = try make(worker, clock: clock, stored: session(now: clock.now))
        do {
            _ = try await service.refresh()
            XCTFail("expected offline")
        } catch let e as AccountError {
            guard case .offline = e else { return XCTFail("\(e)") }
        }
        XCTAssertEqual(store.load(issuer: testConfig.issuer)?.refreshToken, "rt-0")
        let s = await service.session
        XCTAssertNotNil(s)
        // A 5xx (the Worker gave the token back) is not a sign-out either.
        worker.handler = { _ in (500, Data(#"{"error":"server_error"}"#.utf8)) }
        _ = try? await service.refresh()
        let still = await service.session
        XCTAssertNotNil(still)
    }

    func testConcurrentCallersShareOneRefresh() async throws {
        let clock = Clock()
        let worker = FakeWorker { _ in
            try await Task.sleep(for: .milliseconds(50))
            return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600))))
        }
        // Both tokens nearly out: every caller needs a refresh.
        let (service, _) = try make(worker, clock: clock, stored: session(now: clock.now, idLeft: 30, accessLeft: 30))
        async let a = service.accessToken()
        async let b = service.idToken()
        async let c = service.refresh()
        let (ta, _, tc) = try await (a, b, c)
        XCTAssertEqual(ta, "at-rt-1")
        XCTAssertEqual(tc?.refreshToken, "rt-1")
        XCTAssertEqual(worker.requests.count, 1, "a rotated refresh token is never sent twice")
    }

    func testTokensAreRefreshedOnlyNearTheirEnd() async throws {
        let clock = Clock()
        let worker = FakeWorker { _ in (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600)))) }
        let (service, _) = try make(worker, clock: clock, stored: session(now: clock.now))
        let first = try await service.accessToken()
        XCTAssertEqual(first, "at-rt-0")
        XCTAssertEqual(worker.requests.count, 0)
        // The ID token (10 min) must have 2 min left for an admission.
        clock.advance(500)
        let id = try await service.idToken()
        XCTAssertEqual(worker.requests.count, 1)
        XCTAssertNotNil(JWTClaims.decode(id))
    }

    func testMacListRetriesOnceWithAFreshToken() async throws {
        let clock = Clock()
        let worker = FakeWorker { request in
            if request.url?.path == "/token" { return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600)))) }
            XCTAssertEqual(request.httpMethod ?? "GET", "GET")
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer at-rt-0" { return (401, Data(#"{"error":"invalid_token"}"#.utf8)) }
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer at-rt-1")
            return (200, Data(#"{"macs":[{"hostId":"host-aaaa","name":"Studio","noisePub":"\#(Base64URL.encode(Data(repeating: 7, count: 32)))","routes":["100.64.0.2:52345"],"updatedAt":5}]}"#.utf8))
        }
        let (service, _) = try make(worker, clock: clock, stored: session(now: clock.now))
        let macs = try await service.macs()
        XCTAssertEqual(macs.map(\.name), ["Studio"])
        XCTAssertEqual(worker.requests.map { $0.url!.path }, ["/directory/macs", "/token", "/directory/macs"])
    }

    func testPushRegistrationSendsTheHexTokenAndPairedHostsToTheWorker() async throws {
        let clock = Clock()
        let worker = FakeWorker { request in
            if request.url?.path == "/token" { return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600)))) }
            XCTAssertEqual(request.httpMethod, "POST")
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer at-rt-0" { return (401, Data(#"{"error":"invalid_token"}"#.utf8)) }
            let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
            XCTAssertEqual(body?["token"] as? String, "00ab10ff")
            XCTAssertEqual(body?["hostIds"] as? [String], ["host-aaaa", "host-bbbb"])
            return (200, Data(#"{"registered":true}"#.utf8))
        }
        let (service, _) = try make(worker, clock: clock, stored: session(now: clock.now))
        try await service.registerPush(token: Data([0x00, 0xab, 0x10, 0xff]), hostIds: ["host-bbbb", "host-aaaa", "host-bbbb"])
        XCTAssertEqual(worker.requests.map { $0.url!.path }, ["/push/devices", "/token", "/push/devices"])
    }

    func testAHostTokenIsAskedForOneHostAndKeyAndRetriedOnceWithAFreshToken() async throws {
        let clock = Clock()
        let worker = FakeWorker { request in
            if request.url?.path == "/token" { return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600)))) }
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer at-rt-0" { return (401, Data(#"{"error":"invalid_token"}"#.utf8)) }
            let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: String]
            XCTAssertEqual(body, ["hostId": "host-aaaa", "nonce": "n"])
            return (200, Data(#"{"token":"a.b.c"}"#.utf8))
        }
        let (service, _) = try make(worker, clock: clock, stored: session(now: clock.now))
        let token = try await service.hostToken(hostId: "host-aaaa", nonce: "n")
        XCTAssertEqual(token, "a.b.c")
        XCTAssertEqual(worker.requests.map { $0.url!.path }, ["/host-token", "/token", "/host-token"])
    }

    func testPushConfirmationPostsTheSilentPushCodeAndRetriesOnceWithAFreshToken() async throws {
        let clock = Clock()
        let worker = FakeWorker { request in
            if request.url?.path == "/token" { return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600)))) }
            XCTAssertEqual(request.httpMethod, "POST")
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer at-rt-0" { return (401, Data(#"{"error":"invalid_token"}"#.utf8)) }
            let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
            XCTAssertEqual(body?["token"] as? String, "00ab10ff")
            XCTAssertEqual(body?["code"] as? String, "one-time-code-0123456789")
            return (200, Data(#"{"verified":true}"#.utf8))
        }
        let (service, _) = try make(worker, clock: clock, stored: session(now: clock.now))
        try await service.verifyPush(token: Data([0x00, 0xab, 0x10, 0xff]), code: "one-time-code-0123456789")
        XCTAssertEqual(worker.requests.map { $0.url!.path }, ["/push/devices/verify", "/token", "/push/devices/verify"])
    }

    func testSignOutRemovesThePushTokenFromTheAccountBeforeRevoking() async throws {
        let clock = Clock()
        let worker = FakeWorker { _ in (204, Data()) }
        let (service, store) = try make(worker, clock: clock, stored: session(refresh: "rt-7", now: clock.now))
        await service.signOut(pushToken: Data([0xab, 0xcd]))
        XCTAssertNil(store.load(issuer: testConfig.issuer))
        XCTAssertEqual(worker.requests.map { "\($0.httpMethod ?? "GET") \($0.url!.path)" }, ["DELETE /push/devices", "POST /revoke"])
        let removed = worker.requests[0]
        XCTAssertEqual(removed.value(forHTTPHeaderField: "Authorization"), "Bearer at-rt-7")
        let body = try JSONSerialization.jsonObject(with: removed.httpBody ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["token"] as? String, "abcd")
        XCTAssertEqual(FakeWorker.form(worker.requests[1])["token"], "rt-7")
    }

    func testOnlyAWellFormedChallengeCodeIsRead() {
        XCTAssertEqual(PushWire.challengeCode([PushWire.challengeKey: "abc-DEF_123"]), "abc-DEF_123")
        XCTAssertNil(PushWire.challengeCode([:]))
        XCTAssertNil(PushWire.challengeCode([PushWire.challengeKey: ""]))
        XCTAssertNil(PushWire.challengeCode([PushWire.challengeKey: "has space"]))
        XCTAssertNil(PushWire.challengeCode([PushWire.challengeKey: String(repeating: "a", count: 65)]))
        XCTAssertNil(PushWire.challengeCode([PushWire.challengeKey: 42]))
    }

    func testSignOutRevokesAtTheWorkerAndForgets() async throws {
        let clock = Clock()
        let worker = FakeWorker { _ in (200, Data()) }
        let (service, store) = try make(worker, clock: clock, stored: session(refresh: "rt-7", now: clock.now))
        await service.signOut()
        let s = await service.session
        XCTAssertNil(s)
        XCTAssertNil(store.load(issuer: testConfig.issuer))
        XCTAssertEqual(worker.requests.first?.url?.path, "/revoke")
        let f = FakeWorker.form(worker.requests[0])
        XCTAssertEqual(f["token"], "rt-7")
        XCTAssertEqual(f["client_id"], "aftermath-ios")
    }

    func testCodeExchangeSendsTheVerifierAndChecksTheNonce() async throws {
        let clock = Clock()
        let request = AuthorizeRequest(provider: .google, state: "st", nonce: "nn")
        let worker = FakeWorker { r in
            let f = FakeWorker.form(r)
            XCTAssertEqual(f["grant_type"], "authorization_code")
            XCTAssertEqual(f["code"], "the-code")
            XCTAssertEqual(f["code_verifier"], request.pkce.verifier)
            XCTAssertEqual(f["redirect_uri"], "aftermath://auth/callback")
            return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600), nonce: "nn")))
        }
        let client = AccountClient(config: testConfig, http: worker, now: { clock.now })
        let s = try await client.exchange(code: "the-code", request: request)
        XCTAssertEqual(s.refreshToken, "rt-1")
    }

    func testAppleGrantSendsTheRawNonce() async throws {
        let clock = Clock()
        let worker = FakeWorker { r in
            let f = FakeWorker.form(r)
            XCTAssertEqual(f["grant_type"], "urn:aftermath:params:oauth:grant-type:apple-id-token")
            XCTAssertEqual(f["id_token"], "apple.jwt.here")
            XCTAssertEqual(f["nonce"], "raw-nonce")
            return (200, tokenBody(refresh: "rt-1", id: idClaims(exp: clock.now.addingTimeInterval(600))))
        }
        let client = AccountClient(config: testConfig, http: worker, now: { clock.now })
        _ = try await client.signInWithApple(idToken: "apple.jwt.here", nonce: AppleNonce(raw: "raw-nonce"))
    }

    func testFormValuesArePercentEncoded() {
        XCTAssertEqual(AccountClient.formBody(["b": "a b&c=d+e", "a": "x/y"]), "a=x%2Fy&b=a%20b%26c%3Dd%2Be")
    }
}

// MARK: the Mac list

final class MacListTests: XCTestCase {
    let key = Base64URL.encode(Data(repeating: 9, count: 32))

    func testParsesTheDirectoryAndSkipsUnusableRows() throws {
        let body = """
        {"macs":[
          {"hostId":"host-1","name":"Studio","noisePub":"\(key)","routes":["192.168.1.5:52345","100.64.0.2:52345","192.168.1.5:52345"],"updatedAt":20},
          {"hostId":"host-2","name":"  ","noisePub":"\(key)","routes":["[fd7a::1]:52345"],"updatedAt":10},
          {"hostId":"host-3","name":"Bad key","noisePub":"nope","routes":["10.0.0.1:1"],"updatedAt":30},
          {"hostId":"host-4","name":"No route","noisePub":"\(key)","routes":["not a route", 7],"updatedAt":30},
          {"name":"No id","noisePub":"\(key)","routes":["10.0.0.1:1"]}
        ]}
        """
        let macs = try MacDirectory.parse(Data(body.utf8))
        XCTAssertEqual(macs.map(\.hostId), ["host-1", "host-2"])
        XCTAssertEqual(macs[0].routes, ["192.168.1.5:52345", "100.64.0.2:52345"])
        XCTAssertEqual(macs[1].name, "Mac")
        XCTAssertEqual(try MacDirectory.parse(Data(#"{"macs":[]}"#.utf8)), [])
        XCTAssertThrowsError(try MacDirectory.parse(Data(#"{"error":"invalid_token"}"#.utf8)))
    }

    func testRoutes() {
        XCTAssertTrue(MacDirectory.isRoute("192.168.1.5:52345"))
        XCTAssertTrue(MacDirectory.isRoute("studio.tail1234.ts.net:52345"))
        XCTAssertTrue(MacDirectory.isRoute("[fd7a:115c::1]:52345"))
        XCTAssertFalse(MacDirectory.isRoute("192.168.1.5"))
        XCTAssertFalse(MacDirectory.isRoute("192.168.1.5:0"))
        XCTAssertFalse(MacDirectory.isRoute("192.168.1.5:70000"))
        XCTAssertFalse(MacDirectory.isRoute("evil.com/path:1"))
        XCTAssertFalse(MacDirectory.isRoute("user@host:1"))
    }

    func testEntriesMarkMacsAlreadyOnThisPhoneNewestFirst() {
        let a = DirectoryMac(hostId: "a", name: "Old", noisePub: key, routes: ["10.0.0.1:1"], updatedAt: 1)
        let b = DirectoryMac(hostId: "b", name: "New", noisePub: key, routes: ["10.0.0.2:1"], updatedAt: 9)
        let qr = PairedHost(hostId: "a", hostPub: "pub", hostName: "Old", deviceId: "d", routes: [], owner: true)
        let entries = MacListEntry.entries([a, b], paired: [qr])
        XCTAssertEqual(entries.map(\.id), ["b", "a"])
        XCTAssertEqual(entries.map(\.status), [.new, .added])
    }
}

// MARK: admission

/// An in-memory Mac that admits (or refuses) a phone's account request, as `account-admission.ts`.
final class AdmittingMac: StreamDialer, @unchecked Sendable {
    let hostStatic = X25519Private()
    let hostId = "host-acct-1"
    let hostKex = P256.KeyAgreement.PrivateKey()
    let hostNonce = Base64URL.encode(Data(repeating: 3, count: 32))
    let lock = NSLock()
    var reachable: Set<String> = []
    var admit = true
    private var _seen: [[String: Any]] = []
    var seen: [[String: Any]] { lock.withLock { _seen } }
    private var _phoneStatic: Data?
    var phoneStatic: Data? { lock.withLock { _phoneStatic } }

    var noisePub: String { Base64URL.encode(hostStatic.publicKey.rawRepresentation) }

    func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream {
        guard lock.withLock({ reachable.contains("\(host):\(port)") }) else { throw StreamError.connectFailed("no route") }
        let (a, b) = PipeEnd.pair()
        let (s, id, kex, nonce, admit) = (hostStatic, hostId, hostKex, hostNonce, lock.withLock { self.admit })
        Task {
            _ = try? await NoiseStream.respond(b, prologue: Noise.prologue(hostId: id), s: s) { remote, payload in
                guard let m = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] else { return nil }
                self.lock.withLock {
                    self._seen.append(m)
                    self._phoneStatic = remote
                }
                guard admit else { return nil }
                return try? JSONSerialization.data(withJSONObject: ["v": 1, "deviceId": "dev-9", "pairedAs": "owner", "hostPushKexPub": Base64URL.encode(kex.publicKey.x963Representation), "hostNonce": nonce])
            }
        }
        return a
    }
}

final class AdmissionTests: XCTestCase {
    func testRequestCarriesTheTokenAndKeys() throws {
        let r = AdmissionRequest(idToken: "id.jwt.x", deviceName: "  Ada's iPhone ", devicePub: "dp", pushKexPub: "pk", clientNonce: "cn")
        let m = try XCTUnwrap(try JSONSerialization.jsonObject(with: r.payload()) as? [String: Any])
        XCTAssertEqual(m["v"] as? Int, 1)
        XCTAssertEqual(m["idToken"] as? String, "id.jwt.x")
        XCTAssertEqual(m["deviceName"] as? String, "Ada's iPhone")
        XCTAssertEqual(m["devicePub"] as? String, "dp")
        XCTAssertEqual(m["pushKexPub"] as? String, "pk")
        XCTAssertEqual(m["clientNonce"] as? String, "cn")
        let long = AdmissionRequest(idToken: "t", deviceName: String(repeating: "x", count: 300), devicePub: "d", pushKexPub: "p", clientNonce: "c")
        let n = try XCTUnwrap(try JSONSerialization.jsonObject(with: long.payload()) as? [String: Any])
        XCTAssertEqual((n["deviceName"] as? String)?.count, AdmissionRequest.nameMax)
        // The Mac counts UTF-16 units: 60 two-unit emoji are cut to 50, whole.
        let emoji = AdmissionRequest(idToken: "t", deviceName: String(repeating: "😀", count: 60), devicePub: "d", pushKexPub: "p", clientNonce: "c")
        let e = try XCTUnwrap(try JSONSerialization.jsonObject(with: emoji.payload()) as? [String: Any])
        XCTAssertEqual((e["deviceName"] as? String)?.utf16.count, AdmissionRequest.nameMax)
        XCTAssertEqual((e["deviceName"] as? String)?.count, AdmissionRequest.nameMax / 2)
    }

    func testReplyParsing() throws {
        let kex = Base64URL.encode(P256.KeyAgreement.PrivateKey().publicKey.x963Representation)
        let nonce = Base64URL.encode(Data(repeating: 1, count: 32))
        let full = try AdmissionReply.parse(JSONSerialization.data(withJSONObject: ["v": 1, "deviceId": "d", "pairedAs": "owner", "hostPushKexPub": kex, "hostNonce": nonce]))
        XCTAssertEqual(full, AdmissionReply(deviceId: "d", owner: true, hostPushKexPub: kex, hostNonce: nonce))
        let noPush = try AdmissionReply.parse(JSONSerialization.data(withJSONObject: ["v": 1, "deviceId": "d", "pairedAs": "owner", "hostNonce": "short"]))
        XCTAssertNil(noPush.hostPushKexPub)
        XCTAssertThrowsError(try AdmissionReply.parse(Data()), "an empty answer: the Mac already knew the static")
        XCTAssertThrowsError(try AdmissionReply.parse(JSONSerialization.data(withJSONObject: ["v": 2, "deviceId": "d"])))
    }

    func testAdmitsOverNoisePinnedToTheDirectoryKey() async throws {
        let mac = AdmittingMac()
        mac.reachable = ["100.64.0.2:52345"]
        let statics = HostStore(store: MemoryStore())
        let device = SoftDeviceKey()
        let row = DirectoryMac(hostId: mac.hostId, name: "Studio", noisePub: mac.noisePub, routes: ["192.168.1.5:52345", "100.64.0.2:52345"], updatedAt: 1)
        let admission = AccountAdmission(dialer: mac, statics: statics, deviceKey: device, deviceName: "iPhone")
        let admitted = try await admission.admit(row, idToken: "id.jwt.x", account: "acct-1")

        let seen = try XCTUnwrap(mac.seen.first)
        XCTAssertEqual(seen["idToken"] as? String, "id.jwt.x")
        XCTAssertEqual(seen["devicePub"] as? String, device.publicKeyText)
        // The host stored: Noise only, the static the Mac saw, the route that answered first.
        XCTAssertEqual(admitted.host.deviceId, "dev-9")
        XCTAssertTrue(admitted.host.owner)
        XCTAssertEqual(admitted.host.account, "acct-1")
        XCTAssertNil(admitted.host.helloPub)
        XCTAssertEqual(admitted.host.hostNoisePub, mac.noisePub)
        XCTAssertEqual(admitted.host.lastGoodRoute, "100.64.0.2:52345")
        XCTAssertEqual(statics.existingNoiseStatic(hostId: mac.hostId)?.publicKey.rawRepresentation, mac.phoneStatic)
        // Both sides hold the same push key.
        let hostKey = try PairingCrypto.pushKey(own: mac.hostKex, peerPub: seen["pushKexPub"] as! String, hostNonce: mac.hostNonce, clientNonce: seen["clientNonce"] as! String, hostId: mac.hostId, deviceId: "dev-9")
        XCTAssertEqual(admitted.pushKey.map { $0.withUnsafeBytes { Data($0) } }, hostKey.withUnsafeBytes { Data($0) })
    }

    func testACloudHostGetsATokenMadeForItAndNeverTheAccounts() async throws {
        let mac = AdmittingMac()
        mac.reachable = ["1-2-3-4.sslip.io:443"]
        let statics = HostStore(store: MemoryStore())
        let row = DirectoryMac(hostId: mac.hostId, name: "Trial", noisePub: mac.noisePub, routes: ["h.example.com:443", "1-2-3-4.sslip.io:443"], updatedAt: 1)
        let admission = AccountAdmission(dialer: mac, statics: statics, deviceKey: SoftDeviceKey(), deviceName: "iPhone", hostTokens: { "for.\($0).\($1)" })
        let admitted = try await admission.admit(row, idToken: "id.jwt.x", account: "acct-1")
        let nonce = Base64URL.encode(Data(SHA256.hash(data: try XCTUnwrap(mac.phoneStatic))))
        XCTAssertEqual(mac.seen.first?["idToken"] as? String, "for.\(mac.hostId).\(nonce)")
        XCTAssertTrue(admitted.host.isCloud)

        // No way to get one: the account's own token is not shown instead.
        let without = AccountAdmission(dialer: mac, statics: statics, deviceKey: SoftDeviceKey(), deviceName: "iPhone")
        do {
            _ = try await without.admit(row, idToken: "id.jwt.x", account: "acct-1")
            XCTFail("admitted")
        } catch { XCTAssertEqual(error as? AdmissionError, .badRow) }
        XCTAssertEqual(mac.seen.count, 1)
    }

    func testAFreshStaticEachTime() async throws {
        let mac = AdmittingMac()
        mac.reachable = ["10.0.0.2:1"]
        let statics = HostStore(store: MemoryStore())
        let old = try statics.noiseStatic(hostId: mac.hostId)
        let row = DirectoryMac(hostId: mac.hostId, name: "M", noisePub: mac.noisePub, routes: ["10.0.0.2:1"], updatedAt: 1)
        _ = try await AccountAdmission(dialer: mac, statics: statics, deviceKey: SoftDeviceKey(), deviceName: "iPhone").admit(row, idToken: "t", account: "a")
        XCTAssertNotEqual(mac.phoneStatic, old.publicKey.rawRepresentation)
    }

    func testRefusedWhenTheMacDropsTheHandshake() async throws {
        let mac = AdmittingMac()
        mac.reachable = ["10.0.0.2:1"]
        mac.admit = false
        let statics = HostStore(store: MemoryStore())
        let row = DirectoryMac(hostId: mac.hostId, name: "M", noisePub: mac.noisePub, routes: ["10.0.0.2:1"], updatedAt: 1)
        do {
            _ = try await AccountAdmission(dialer: mac, statics: statics, deviceKey: SoftDeviceKey(), deviceName: "iPhone").admit(row, idToken: "t", account: "a")
            XCTFail("expected refused")
        } catch {
            XCTAssertEqual(error as? AdmissionError, .refused)
        }
        XCTAssertNil(statics.existingNoiseStatic(hostId: mac.hostId), "a refused static is not kept")
    }

    func testUnreachableWhenNoRouteConnects() async throws {
        let mac = AdmittingMac()
        let row = DirectoryMac(hostId: mac.hostId, name: "M", noisePub: mac.noisePub, routes: ["10.0.0.2:1", "100.64.0.2:1"], updatedAt: 1)
        do {
            _ = try await AccountAdmission(dialer: mac, statics: HostStore(store: MemoryStore()), deviceKey: SoftDeviceKey(), deviceName: "iPhone").admit(row, idToken: "t", account: "a")
            XCTFail("expected unreachable")
        } catch {
            XCTAssertEqual(error as? AdmissionError, .unreachable)
        }
        XCTAssertTrue(mac.seen.isEmpty, "the token never left the phone")
    }

    func testAnotherKeyAtTheAddressNeverSeesTheToken() async throws {
        // The directory pins the Mac's static: a different Mac at that address cannot decrypt message 1.
        let impostor = AdmittingMac()
        impostor.reachable = ["10.0.0.2:1"]
        let real = X25519Private()
        let row = DirectoryMac(hostId: impostor.hostId, name: "M", noisePub: Base64URL.encode(real.publicKey.rawRepresentation), routes: ["10.0.0.2:1"], updatedAt: 1)
        do {
            _ = try await AccountAdmission(dialer: impostor, statics: HostStore(store: MemoryStore()), deviceKey: SoftDeviceKey(), deviceName: "iPhone").admit(row, idToken: "t", account: "a")
            XCTFail("expected refused")
        } catch {
            XCTAssertEqual(error as? AdmissionError, .refused)
        }
        XCTAssertTrue(impostor.seen.isEmpty)
    }
}

// MARK: account hosts are Noise only

final class AccountHostTests: XCTestCase {
    func testHelloWithoutAPinnedSigningKeyChecksTheIdOnly() throws {
        let data = Data(#"{"hostId":"h1","sig":"bogus","contract":"1.4"}"#.utf8)
        XCTAssertEqual(try Hello.read(data, date: nil, hostId: "h1", hostPub: nil, challenge: "c").contract, "1.4")
        XCTAssertThrowsError(try Hello.read(data, date: nil, hostId: "h2", hostPub: nil, challenge: "c"))
        // A QR host still needs the proof.
        let pub = Base64URL.encode(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation)
        XCTAssertThrowsError(try Hello.read(data, date: nil, hostId: "h1", hostPub: pub, challenge: "c"))
    }

    func testOldStoredHostsDecodeAsQRHosts() throws {
        let json = #"[{"hostId":"h","hostPub":"p","hostName":"Mac","deviceId":"d","routes":["10.0.0.1:1"],"owner":true,"pairedAt":"2026-01-01T00:00:00Z"}]"#
        let hosts = HostStore.decode(Data(json.utf8))
        XCTAssertEqual(hosts.count, 1)
        XCTAssertFalse(hosts[0].viaAccount)
        XCTAssertEqual(hosts[0].helloPub, "p")
    }

    func testAnAccountHostIsNeverDialedInPlaintext() async throws {
        let plain = FakeHost(reachable: ["10.0.0.2:1"])
        let host = PairedHost(hostId: "h", hostPub: "", hostName: "Studio", deviceId: "d", routes: ["10.0.0.2:1"], owner: true, hostNoisePub: Base64URL.encode(Data(repeating: 5, count: 32)), account: "acct-1")
        // No Noise setup at all, and a Noise setup without the static: both refuse to dial.
        let none = HostConnection(host: host, key: SoftDeviceKey(), transport: plain, noise: nil)
        do { _ = try await none.dial("10.0.0.2:1"); XCTFail("dialed") } catch {}
        let noStatic = HostConnection(host: host, key: SoftDeviceKey(), transport: plain, noise: .tcp(statics: HostStore(store: MemoryStore())))
        do { _ = try await noStatic.dial("10.0.0.2:1"); XCTFail("dialed") } catch {}
        XCTAssertTrue(plain.sockets.isEmpty)
        XCTAssertTrue(plain.fetched.isEmpty)
    }
}
