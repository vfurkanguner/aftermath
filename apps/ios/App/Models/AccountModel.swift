import AftermathKit
import AuthenticationServices
import CryptoKit
import Foundation
import Observation
import UIKit

/// The Aftermath account on this iPhone (spec 2026-12-11, "iPhone"): sign in (Apple natively,
/// Google and email in the Worker's web page), the account's Macs from the directory, connecting
/// to one with the account, and sign out. Nil `config`: this build has no auth Worker, so only QR
/// pairing is offered.
@MainActor
@Observable
final class AccountModel {
    enum MacsState: Equatable {
        case idle
        case loading
        case loaded
        case failed(String)
    }

    /// What connecting to a directory Mac came to.
    enum ConnectOutcome: Equatable {
        case connected
        /// No route answered: "Is Tailscale on, on both devices?"
        case noAnswer
        /// The Mac answered and turned this iPhone away.
        case refused
        case failed(String)
    }

    let config: AccountConfig?
    @ObservationIgnored private let service: AccountService?
    private(set) var signedIn = false
    private(set) var email: String?
    private(set) var directory: [DirectoryMac] = []
    private(set) var macsState: MacsState = .idle
    /// The Mac being connected to (its row shows a spinner).
    private(set) var connecting: String?
    /// Serializes admission per host so concurrent auto-connect and tap cannot overwrite Keychain Noise statics.
    @ObservationIgnored private var connectingHosts: Set<String> = []
    /// The ways to sign in the Worker offers (everything until its discovery answers).
    private(set) var offer: AccountOffer = .all

    /// Set by `AppModel`: where an admitted Mac goes (`switchTab` false for background auto-connect),
    /// routes for Macs it already has, and directory refresh notification.
    @ObservationIgnored var admitted: (PairedHost, SymmetricKey?, Bool) -> Void = { _, _, _ in }
    @ObservationIgnored var learnedRoutes: (String, [String]) -> Void = { _, _ in }
    @ObservationIgnored var onDirectoryLoaded: () -> Void = {}
    @ObservationIgnored var onSignedIn: () -> Void = {}
    @ObservationIgnored var onSignedOut: () -> Void = {}

    init(secrets: SecretStore, config: AccountConfig? = AccountConfig.fromBundle()) {
        self.config = config
        guard let config else {
            service = nil
            return
        }
        let store = AccountTokenStore(store: secrets)
        let session = store.load(issuer: config.issuer)
        service = AccountService(client: AccountClient(config: config), store: store)
        signedIn = session != nil
        email = session?.email
    }

    var available: Bool { config != nil }

    /// AFT-546: relay tickets while signed in (nil without an account set up): away from the Mac's
    /// network, its relay room is dialed after its own routes.
    var relayTickets: RelayTickets? {
        guard let service else { return nil }
        return { hostId in try await service.relayTicket(hostId: hostId) }
    }

    /// Wakes the account's cloud hosts (nil without an account set up); one for all of them.
    @ObservationIgnored private(set) lazy var waker: CloudWaker? = service.map { CloudWaker(control: CloudControl($0)) }

    /// The directory's Macs against this iPhone's hosts.
    func entries(paired: [PairedHost]) -> [MacListEntry] { MacListEntry.entries(directory, paired: paired) }

    // MARK: launch

    /// On launch: refresh the session (a refused refresh token signs out), then the Mac list.
    func launch() async {
        guard let service, signedIn else { return }
        do {
            let s = try await service.refresh()
            apply(s)
        } catch {
            // Offline: keep the session; the list says why below.
        }
        await loadMacs()
    }

    // MARK: sign-in

    /// Reads which ways to sign in the Worker offers (the sign-in step shows only those).
    func loadOffer() async {
        guard let config, let offered = try? await AccountClient(config: config).offered() else { return }
        offer = offered
    }

    /// Continue with Apple: native when the Worker takes Apple ID tokens, its web page otherwise.
    func signInWithApple(authenticate: (URL) async throws -> URL) async throws {
        if offer.appleNative { try await signInWithAppleNatively() } else { try await signInOnWeb(.apple, authenticate: authenticate) }
    }

    /// Native Sign in with Apple, then the Worker's `/token` with Apple's ID token.
    private func signInWithAppleNatively() async throws {
        guard let service, let config else { throw AccountError.notConfigured }
        let nonce = AppleNonce()
        let appleToken = try await AppleSignIn.idToken(nonce: nonce)
        let session = try await AccountClient(config: config).signInWithApple(idToken: appleToken, nonce: nonce)
        try await service.signedIn(session)
        apply(session)
        onSignedIn()
        await loadMacs()
    }

    /// Google or email (or Apple on the web) in the Worker's page: `authenticate` runs
    /// `ASWebAuthenticationSession` on the URL and returns the `aftermath://auth/callback` redirect.
    func signInOnWeb(_ provider: AccountProvider?, authenticate: (URL) async throws -> URL) async throws {
        guard let service, let config else { throw AccountError.notConfigured }
        let request = AuthorizeRequest(provider: provider)
        let callback: URL
        do {
            callback = try await authenticate(request.url(config))
        } catch let e as ASWebAuthenticationSessionError where e.code == .canceledLogin {
            throw AccountError.cancelled
        }
        let code = try request.code(from: callback, config: config)
        let session = try await AccountClient(config: config).exchange(code: code, request: request)
        try await service.signedIn(session)
        apply(session)
        onSignedIn()
        await loadMacs()
    }

    /// Signs out here and revokes at the Worker. Macs already on this iPhone stay (each keeps this
    /// iPhone until it is removed there).
    func signOut() async {
        // The account's Macs stop reaching this phone: its token leaves the account at the Worker.
        await service?.signOut(pushToken: PushCoordinator.shared.token)
        apply(nil)
        onSignedOut()
        directory = []
        macsState = .idle
    }

    private func apply(_ session: AccountSession?) {
        signedIn = session != nil
        email = session?.email
    }

    // MARK: the Mac list

    /// `GET /directory/macs` (launch, pull-to-refresh, after sign-in). Routes of Macs already on
    /// this iPhone are learned too.
    func loadMacs() async {
        guard let service, signedIn else { return }
        macsState = .loading
        do {
            let macs = try await service.macs()
            directory = macs
            macsState = .loaded
            for mac in macs { learnedRoutes(mac.hostId, mac.routes) }
            onDirectoryLoaded()
        } catch AccountError.signedOut {
            apply(nil)
            onSignedOut()
            directory = []
            macsState = .idle
        } catch {
            macsState = .failed((error as? AccountError)?.message ?? error.localizedDescription)
        }
    }

    // MARK: push

    /// Push through the Worker (AFT-552): this iPhone's APNs token under the account, with the
    /// Macs it is paired to, so a signed-in Mac pushes without an APNs key of its own. Best effort.
    func registerPush(token: Data, hostIds: [String]) async {
        guard let service, signedIn else { return }
        try? await service.registerPush(token: token, hostIds: hostIds)
    }

    /// The code the Worker's silent push carried: proves this iPhone holds the token. Best effort.
    @discardableResult
    func verifyPush(token: Data, code: String) async -> Bool {
        guard let service, signedIn else { return false }
        return (try? await service.verifyPush(token: token, code: code)) != nil
    }

    // MARK: connecting

    /// Admits this iPhone to `mac` with the account's ID token, over Noise pinned to the
    /// directory's key. On success the Mac is stored and its connection starts.
    func connect(_ mac: DirectoryMac, deviceKey: any DeviceKey, statics: NoiseStatics, switchTab: Bool = true) async -> ConnectOutcome {
        guard let service else { return .failed(AccountError.notConfigured.message) }
        guard !connectingHosts.contains(mac.hostId) else { return .noAnswer }
        connectingHosts.insert(mac.hostId)
        connecting = mac.hostId
        defer {
            connectingHosts.remove(mac.hostId)
            if connecting == mac.hostId { connecting = connectingHosts.first }
        }
        do {
            let idToken = try await service.idToken()
            guard let sub = await service.session?.sub else { return .failed(AccountError.signedOut.message) }
            let admission = AccountAdmission(statics: statics, deviceKey: deviceKey, deviceName: UIDevice.current.name, relayTickets: relayTickets, hostTokens: { try await service.hostToken(hostId: $0, nonce: $1) })
            let result = try await admission.admit(mac, idToken: idToken, account: sub)
            guard signedIn else { return .failed(AccountError.signedOut.message) }
            admitted(result.host, result.pushKey, switchTab)
            return .connected
        } catch let e as AdmissionError {
            switch e {
            case .unreachable: return .noAnswer
            case .refused: return .refused
            case .badRow: return .failed("\(mac.name)'s entry in your account has no address this iPhone can use.")
            case .badAnswer: return .failed("Unexpected answer from \(mac.name). Update Aftermath on it.")
            }
        } catch AccountError.signedOut {
            apply(nil)
            return .failed(AccountError.signedOut.message)
        } catch let e as AccountError {
            return .failed(e.message)
        } catch {
            return .failed(error.localizedDescription)
        }
    }
}
