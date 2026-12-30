import AftermathKit
import Foundation
import UIKit
import UserNotifications

/// Notifications on the phone (iPhone spec §6.4): the categories, the APNs token, and what a tap
/// or an action does. Approve needs the phone unlocked (`.authenticationRequired`); Deny works from
/// the lock screen. Both run in the background: one signed `POST /rpc-once` to the host, and a local
/// notification "Couldn't reach <host>. Open to answer." when that fails. The handler reads the
/// hosts and the device key from the Keychain itself, so it works on a background launch before
/// any screen exists.
@MainActor
final class PushCoordinator: NSObject, UNUserNotificationCenterDelegate {
    static let shared = PushCoordinator()

    /// The APNs token once iOS hands it over; `onToken` hears it (and every later one).
    private(set) var token: Data?
    var onToken: ((Data) -> Void)?
    /// A tapped notification's thread, for the app to open (`hostId`, `threadId`).
    var onOpenThread: ((String, String) -> Void)?
    private(set) var pendingOpen: (hostId: String, threadId: String)?

    /// A debug build talks to APNs' sandbox (its `aps-environment` is `development`).
    static var sandbox: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let approve = UNNotificationAction(identifier: PushWire.actionApprove, title: "Approve", options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: PushWire.actionDeny, title: "Deny", options: [])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: PushWire.categoryApproval, actions: [approve, deny], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: PushWire.categoryTurn, actions: [], intentIdentifiers: [], options: []),
        ])
    }

    /// Asks once (iOS remembers the answer), then registers with APNs.
    func requestPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            Task { @MainActor in
                if let token = Self.testToken {
                    PushCoordinator.shared.received(token: token)
                } else {
                    UIApplication.shared.registerForRemoteNotifications()
                }
            }
        }
    }

    /// Onboarding's last step: asks (once; iOS remembers), registers with APNs when allowed, and
    /// says whether notifications are on.
    func askPermission() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted {
            if let token = Self.testToken { received(token: token) } else { UIApplication.shared.registerForRemoteNotifications() }
        }
        return granted
    }

    /// The phone's own permission (Settings says so when it's off).
    static func permission() async -> NotificationPermission {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .denied: return .denied
        case .notDetermined: return .undetermined
        default: return .allowed
        }
    }

    /// Debug builds only (iPhone spec §10, the e2e rig in `e2e/ios`): `-AftermathTestPushToken <hex>`
    /// stands in for the APNs token, as an unsigned simulator build gets none from Apple. The host
    /// then captures what it would send (`AFTERMATH_TEST_APNS=capture:<dir>`) and the rig delivers
    /// it with `simctl push`. Compiled out of Release.
    nonisolated static var testToken: Data? {
        #if DEBUG
        guard let hex = UserDefaults.standard.string(forKey: "AftermathTestPushToken"), !hex.isEmpty, hex.count % 2 == 0 else { return nil }
        var bytes = [UInt8]()
        var at = hex.startIndex
        while at < hex.endIndex {
            let next = hex.index(at, offsetBy: 2)
            guard let byte = UInt8(hex[at..<next], radix: 16) else { return nil }
            bytes.append(byte)
            at = next
        }
        return Data(bytes)
        #else
        return nil
        #endif
    }

    func received(token: Data) {
        self.token = token
        onToken?(token)
    }

    /// The Worker's code for this iPhone's token; `onChallenge` posts it back with the account.
    var onChallenge: ((Data, String) async -> Void)?

    func challenged(code: String) async {
        guard let token, let onChallenge else { return }
        await onChallenge(token, code)
    }

    func takePendingOpen() -> (hostId: String, threadId: String)? {
        defer { pendingOpen = nil }
        return pendingOpen
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        let hostId = info[PushWire.infoHostId] as? String
        let threadId = info[PushWire.infoThreadId] as? String
        let requestId = info[PushWire.infoRequestId] as? String
        if let decision = RpcOnce.Decision(action: response.actionIdentifier) {
            guard let hostId, let threadId, let requestId else { return }
            await Self.act(hostId: hostId, threadId: threadId, call: .respond(threadId: threadId, requestId: requestId, decision: decision))
            return
        }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier, let hostId, let threadId else { return }
        await MainActor.run {
            if let open = onOpenThread { open(hostId, threadId) } else { pendingOpen = (hostId, threadId) }
        }
    }

    /// One request to a host, from the Keychain alone; nil: not paired with it.
    nonisolated static func send(_ call: RpcOnce.Call, hostId: String) async -> (host: PairedHost, outcome: RpcOnce.Outcome)? {
        let shared = SharedKeychain.store()
        let store = HostStore(store: shared)
        guard let host = store.hosts().first(where: { $0.hostId == hostId }) else { return nil }
        let relayTickets: RelayTickets? = AccountConfig.fromBundle().flatMap { config in
            let tokens = AccountTokenStore(store: shared)
            guard tokens.load(issuer: config.issuer) != nil else { return nil }
            let service = AccountService(client: AccountClient(config: config), store: tokens)
            return { id in try await service.relayTicket(hostId: id) }
        }
        guard let key = try? DeviceKeyStore.loadOrCreate(store: KeychainStore(), soft: AppModel.useSoftKeys) else { return (host, .unreachable) }
        let post = RpcOnce.post(for: host, noise: .tcp(statics: store, relayTickets: relayTickets), plain: RpcOnce.urlSessionPost())
        return (host, await RpcOnce.send(host: host, key: key, call: call, includeRelay: relayTickets != nil, post: post))
    }

    /// What a button does; a failure posts a local notification that opens the thread.
    nonisolated static func act(hostId: String, threadId: String, call: RpcOnce.Call) async {
        guard let (host, outcome) = await send(call, hostId: hostId) else { return }
        // Answered: nothing to say. Unreachable or refused (already answered, owner-only, access
        // removed): the user tapped a button and must learn it did nothing.
        let body: String
        switch outcome {
        case .answered: return
        case .unreachable: body = "Couldn't reach \(host.hostName). Open to answer."
        case .refused: body = "Couldn't answer on \(host.hostName). Open to see why."
        }
        let content = UNMutableNotificationContent()
        content.title = host.hostName
        content.body = body
        content.threadIdentifier = "\(hostId):\(threadId)"
        content.categoryIdentifier = PushWire.categoryTurn
        content.userInfo = [PushWire.infoHostId: hostId, PushWire.infoThreadId: threadId]
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "rpc-once-\(hostId)-\(threadId)", content: content, trigger: nil))
    }
}

/// A thread a notification asks to open.
struct OpenThread: Identifiable, Equatable {
    let hostId: String
    let threadId: String
    /// With the files its last turn changed.
    var review = false
    var id: String { "\(hostId):\(threadId)" }
}

/// The UIKit side the token arrives on.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        MainActor.assumeIsolated {
            PushCoordinator.shared.install()
            LiveCoordinator.shared.install()
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        MainActor.assumeIsolated { PushCoordinator.shared.received(token: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {}

    /// The auth Worker's silent push to a newly registered token (AFT-552): its one-time code is
    /// posted back with the account, which proves this iPhone holds the token.
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        guard let code = PushWire.challengeCode(userInfo) else { return .noData }
        await PushCoordinator.shared.challenged(code: code)
        return .newData
    }
}
