import Foundation

/*
 * Account sign-in (spec 2026-12-11, "iPhone"): Aftermath's own auth Worker, an OpenID Connect
 * provider for public clients. The app knows only its public URL, baked in at build time from
 * `AFTERMATH_AUTH_URL` (Info.plist `AftermathAuthURL`). Unset: Aftermath's own Worker
 * (`defaultURL`), so a released build signs in with no setup. `none`: no account sign-in, QR
 * pairing only (the E2E simulator build).
 */

public struct AccountConfig: Equatable, Sendable {
    /// The Info.plist key the build fills from `AFTERMATH_AUTH_URL`.
    public static let infoKey = "AftermathAuthURL"
    /// The Worker's client id for this app (`ACCOUNT_IOS_CLIENT`).
    public static let clientId = "aftermath-ios"
    /// The only redirect the Worker accepts for this client.
    public static let redirectURI = "aftermath://auth/callback"
    public static let callbackScheme = "aftermath"
    /// Who the account is, and its Macs in the directory (`ACCOUNT_SCOPES`).
    public static let scope = "openid email directory"

    /// The Worker's origin: its OIDC issuer (`iss`).
    public let issuer: String

    /// The Worker's URL from build settings, or nil when it is unset, an unexpanded `$(…)`, or not
    /// https (plain http only for a Worker on this machine during development).
    public init?(text: String?) {
        guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty, !raw.hasPrefix("$("),
              let c = URLComponents(string: raw), let scheme = c.scheme?.lowercased(), let host = c.host?.lowercased(), !host.isEmpty
        else { return nil }
        let local = host == "localhost" || host == "127.0.0.1"
        guard scheme == "https" || (scheme == "http" && local) else { return nil }
        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host
        origin.port = c.port
        guard let text = origin.string else { return nil }
        issuer = text
    }

    /// Aftermath's auth Worker (`infra/auth-worker`). The Mac app has the same default.
    public static let defaultURL = "https://auth.getaftermath.co"
    /// The `AFTERMATH_AUTH_URL` that turns account sign-in off.
    public static let off = "none"

    /// The build's setting: unset (empty, or an unexpanded `$(…)`) is `defaultURL`; `none` is no
    /// account sign-in; anything else must pass `init?(text:)`.
    public static func resolve(_ text: String?) -> AccountConfig? {
        let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if raw.lowercased() == off { return nil }
        return AccountConfig(text: raw.isEmpty || raw.hasPrefix("$(") ? defaultURL : raw)
    }

    public static func fromBundle(_ bundle: Bundle = .main) -> AccountConfig? {
        resolve(bundle.object(forInfoDictionaryKey: infoKey) as? String)
    }

    func endpoint(_ path: String) -> URL { URL(string: issuer + path)! }

    public var authorizeURL: URL { endpoint("/authorize") }
    public var tokenURL: URL { endpoint("/token") }
    public var revokeURL: URL { endpoint("/revoke") }
    /// `ACCOUNT_DIRECTORY_PATH`.
    public var directoryURL: URL { endpoint("/directory/macs") }
    /// Push through the Worker (AFT-552): this iPhone's APNs token under the account.
    public var pushDevicesURL: URL { endpoint("/push/devices") }
    /// The one-time code a registration's silent push carried, posted back to confirm the token.
    public var pushVerifyURL: URL { endpoint("/push/devices/verify") }
}

/// The web providers the Worker's `/authorize` page offers (`provider=` skips its page).
public enum AccountProvider: String, Sendable, CaseIterable {
    case apple, google, email
}

/// What the Worker offers, from its discovery document.
public struct AccountOffer: Equatable, Sendable {
    public let providers: [AccountProvider]
    /// Native Sign in with Apple (`APPLE_BUNDLE_ID` set on the Worker).
    public let appleNative: Bool

    public init(providers: [AccountProvider], appleNative: Bool) {
        self.providers = providers
        self.appleNative = appleNative
    }

    /// Everything (before discovery answers, or when it can't be read: the Worker's page then
    /// says what it really offers).
    public static let all = AccountOffer(providers: AccountProvider.allCases, appleNative: true)

    public static func parse(_ data: Data, config: AccountConfig) throws -> AccountOffer {
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], m["issuer"] as? String == config.issuer else {
            throw AccountError.badAnswer
        }
        let names = m["aftermath_providers"] as? [String] ?? []
        let grants = m["grant_types_supported"] as? [String] ?? []
        return AccountOffer(
            providers: AccountProvider.allCases.filter { names.contains($0.rawValue) },
            appleNative: grants.contains(AccountClient.appleGrant)
        )
    }
}
