import AftermathKit
import CryptoKit
import Foundation
import Network
import Observation
import UIKit

/// The app's state: the device key, the paired hosts and their connections, the pairing in progress.
@MainActor
@Observable
final class AppModel {
    let store: HostStore
    let secrets: SecretStore
    let transport: HostTransport = URLSessionTransport()
    /// The Aftermath account (spec 2026-12-11): sign-in, the account's Macs, connecting to one.
    let account: AccountModel
    /// The first-launch setup while it shows.
    var onboarding: OnboardingStart?
    /// A setup view is on screen (first launch, or Settings → Sign in): it presents the QR pairing.
    var setupShowing = false
    private(set) var deviceKey: (any DeviceKey)?
    private(set) var keyFailure: String?
    private(set) var hosts: [HostModel] = []
    var pairing: PairFlow?
    /// Calm redesign 2: the tab on screen (Chats, Board, Macs, Settings). With no Mac yet the app
    /// opens on Macs, where "Add a Mac" is.
    var tab: AppTab = .chats
    /// The Mac whose chats and board show (the Chats tab's Mac picker); the first Mac until one is
    /// chosen, or when the chosen one is gone.
    var chosenHostId: String?
    /// Where each Mac's board was left (its project and column), by host id: only the shown tab is
    /// built, so the Board tab reopens on these instead of the defaults.
    var boardPlaces: [String: BoardPlace] = [:]
    /// Pushed screens that hide the tab bar (a thread), each by its own token.
    var tabBarHiders: Set<UUID> = []
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    /// Only mobile data reaches out now.
    @ObservationIgnored private var cellular = false
    @ObservationIgnored private var pushVerified = false
    @ObservationIgnored private var lastPushRegisterAt: Date?
    @ObservationIgnored private var lastAccountSyncAt: Date?
    @ObservationIgnored private var autoConnectTask: Task<Void, Never>?
    @ObservationIgnored private var needsAutoConnectRescan = false
    /// Macs the user deliberately refused or that rejected admission this session (not retried until refresh/manual tap).
    @ObservationIgnored private var autoConnectRefused: Set<String> = []
    private static let manuallyUnpairedKey = "AftermathManuallyUnpairedHostIds"

    /// A notification tapped (or an action that failed): the thread to open.
    var openThread: OpenThread?
    /// The New thread widget tapped: the thread list opens the composer.
    var startThread: StartThread?

    init() {
        // The device key stays in the app's own items; the hosts and their push keys go to the group
        // the Notification Service Extension shares (spec §6.2), carried over from older builds.
        secrets = KeychainStore()
        let shared = SharedKeychain.store()
        store = HostStore(store: shared)
        if let legacy = SharedKeychain.legacy(shared: shared, ownGroup: SharedKeychain.ownGroup()) { store.adopt(from: legacy) }
        do {
            deviceKey = try DeviceKeyStore.loadOrCreate(store: secrets, soft: Self.useSoftKeys)
        } catch {
            keyFailure = error.localizedDescription
        }
        // The account's tokens sit with the hosts, in the shared group (spec: "existing SharedKeychain").
        account = AccountModel(secrets: shared)
        hosts = store.hosts().sorted { $0.pairedAt < $1.pairedAt }.map(makeHost)
        if hosts.isEmpty {
            tab = .macs
        } else {
            let paired = hosts.map(\.id)
            Task { await ThreadCache.app.keepOnly(hosts: paired) }
        }
        account.admitted = { [weak self] host, pushKey, switchTab in
            guard let self else { return }
            // Ignore a late background auto-connect that finished after sign-out or manual unpair.
            if !switchTab && (!self.account.signedIn || self.manuallyUnpairedHostIds.contains(host.hostId)) { return }
            self.paired(host, pushKey: pushKey, switchTab: switchTab)
        }
        account.learnedRoutes = { [weak self] hostId, routes in self?.learn(routes: routes, hostId: hostId) }
        LiveCoordinator.shared.tidy(paired: hosts.map(\.id))
        account.onDirectoryLoaded = { [weak self] in self?.scheduleAutoConnect() }
        account.onSignedIn = { [weak self] in
            self?.pushVerified = false
            self?.autoConnectRefused = []
            self?.registerPushWithAccount()
        }
        account.onSignedOut = { [weak self] in
            self?.autoConnectTask?.cancel()
            self?.autoConnectTask = nil
            self?.needsAutoConnectRescan = false
            self?.pushVerified = false
            self?.lastPushRegisterAt = nil
            self?.autoConnectRefused = []
            self?.clearManuallyUnpaired()
        }
        // First launch: the setup, unless this iPhone already has a Mac (an older build paired it).
        if !Self.onboardingDone, hosts.isEmpty, keyFailure == nil { onboarding = .welcome }
        let push = PushCoordinator.shared
        push.onToken = { [weak self] token in
            for host in self?.hosts ?? [] { host.registerPush(token: token) }
            self?.pushVerified = false
            self?.registerPushWithAccount()
        }
        push.onChallenge = { [weak self] token, code in
            if await self?.account.verifyPush(token: token, code: code) == true {
                self?.pushVerified = true
            }
        }
        push.onOpenThread = { [weak self] hostId, threadId in self?.show(thread: OpenThread(hostId: hostId, threadId: threadId)) }
        if let pending = push.takePendingOpen() { show(thread: OpenThread(hostId: pending.hostId, threadId: pending.threadId)) }
        if !hosts.isEmpty { push.requestPermission() }
    }

    // MARK: onboarding

    static let onboardingDoneKey = "AftermathOnboardingDone"
    /// Debug only: `-AftermathTestOnboardingStep <step>` opens the setup on that step (see
    /// `OnboardingView`), for the UI tests' design snapshots.
    static let testOnboardingStepKey = "AftermathTestOnboardingStep"
    /// Debug only: `-AftermathTestPairPhase scan|code|wait|done` opens Add a Mac on that step (a
    /// stand-in flow that pairs nothing), for the same snapshots.
    static let testPairPhaseKey = "AftermathTestPairPhase"
    /// Debug only: `-AftermathTestAppearance light|dark` forces the app's scheme, for the same
    /// snapshots (the simulator's own appearance switch was seen not to reach the screen).
    static let testAppearanceKey = "AftermathTestAppearance"
    /// Debug only: `-AftermathTestHoldSplash YES` keeps the splash up once the mark is drawn, for
    /// the same snapshots.
    static let testHoldSplashKey = "AftermathTestHoldSplash"

    /// Whether the first-launch setup was finished or skipped (the UI tests pass
    /// `-AftermathOnboardingDone YES`).
    static var onboardingDone: Bool {
        get { UserDefaults.standard.bool(forKey: onboardingDoneKey) }
        set { UserDefaults.standard.set(newValue, forKey: onboardingDoneKey) }
    }

    #if DEBUG
    /// The UI tests' design snapshots: the setup on one step (paired or not), or the Add a Mac
    /// sheet on one of its steps with a stand-in code. Applied once the first screen is up: a cover
    /// or sheet asked for while the app builds its first frame may never be presented.
    func applySnapshotHooks() async {
        let defaults = UserDefaults.standard
        let step = defaults.string(forKey: Self.testOnboardingStepKey) ?? ""
        let phase = defaults.string(forKey: Self.testPairPhaseKey) ?? ""
        guard !step.isEmpty || !phase.isEmpty else { return }
        // Past the splash (1.1 s) and its cross-fade.
        try? await Task.sleep(for: .seconds(1.5))
        if !step.isEmpty { onboarding = .welcome }
        if !phase.isEmpty {
            addMac()
            switch phase {
            case "code": pairing?.showForSnapshot(.code("482913"))
            case "wait": pairing?.showForSnapshot(.waitingForApproval("482913"))
            case "done": pairing?.showForSnapshot(.done)
            default: break
            }
        }
    }
    #endif

    func finishOnboarding() {
        Self.onboardingDone = true
        onboarding = nil
    }

    /// On launch: the account's session and Mac list (which auto-connects same-account Macs).
    func launchAccount() async {
        lastAccountSyncAt = Date()
        await account.launch()
        registerPushWithAccount()
    }

    /// Foreground sync: refreshes the account directory at most every 30 s so newly online Macs on
    /// the same account connect automatically without manual pairing.
    func syncAccountMacsIfNeeded() {
        guard account.signedIn else { return }
        if let last = lastAccountSyncAt, Date().timeIntervalSince(last) < 30 { return }
        lastAccountSyncAt = Date()
        Task { await account.loadMacs() }
    }

    private var manuallyUnpairedHostIds: Set<String> {
        Set(UserDefaults.standard.stringArray(forKey: Self.manuallyUnpairedKey) ?? [])
    }

    private func markManuallyUnpaired(_ hostId: String) {
        var ids = manuallyUnpairedHostIds
        ids.insert(hostId)
        UserDefaults.standard.set(Array(ids), forKey: Self.manuallyUnpairedKey)
    }

    private func unmarkManuallyUnpaired(_ hostId: String) {
        var ids = manuallyUnpairedHostIds
        if ids.remove(hostId) != nil {
            UserDefaults.standard.set(Array(ids), forKey: Self.manuallyUnpairedKey)
        }
    }

    private func clearManuallyUnpaired() {
        UserDefaults.standard.removeObject(forKey: Self.manuallyUnpairedKey)
    }

    /// Serialized auto-admission for Macs signed into the same Aftermath account.
    func scheduleAutoConnect() {
        if autoConnectTask != nil {
            needsAutoConnectRescan = true
            return
        }
        autoConnectTask = Task { [weak self] in
            guard let self else { return }
            defer { self.autoConnectTask = nil }
            repeat {
                self.needsAutoConnectRescan = false
                await self.autoConnectDirectoryMacs()
            } while self.needsAutoConnectRescan && !Task.isCancelled && self.account.signedIn
        }
    }

    /// Runs or joins the serialized auto-connect pass (used by onboarding so it never races `scheduleAutoConnect`).
    func runAutoConnectIfNeeded() async {
        scheduleAutoConnect()
        await autoConnectTask?.value
    }

    private func autoConnectDirectoryMacs() async {
        guard account.signedIn, let key = deviceKey else { return }
        let unpaired = manuallyUnpairedHostIds
        let candidates = MacListEntry.entries(account.directory, paired: hosts.map(\.paired))
            .filter { $0.status == .new && !unpaired.contains($0.id) && !autoConnectRefused.contains($0.id) }
            .map(\.mac)
        for mac in candidates {
            if Task.isCancelled || !account.signedIn { return }
            if hosts.contains(where: { $0.id == mac.hostId }) || manuallyUnpairedHostIds.contains(mac.hostId) { continue }
            let hadHosts = !hosts.isEmpty
            let outcome = await account.connect(mac, deviceKey: key, statics: store, switchTab: !hadHosts)
            if outcome == .refused {
                autoConnectRefused.insert(mac.hostId)
            }
        }
    }

    /// The APNs token with the account's Worker (AFT-552), once iOS handed it over and an account is signed in.
    func registerPushWithAccount() {
        guard let token = PushCoordinator.shared.token else { return }
        lastPushRegisterAt = Date()
        let hostIds = hosts.map(\.id)
        let account = account
        Task { await account.registerPush(token: token, hostIds: hostIds) }
    }

    /// AFT-553: if an earlier silent challenge was dropped or failed, retry registration on the next
    /// foreground once the Worker's 60 s challenge resend window has passed.
    func refreshPushRegistrationIfNeeded() {
        guard account.signedIn, !pushVerified else { return }
        if let last = lastPushRegisterAt, Date().timeIntervalSince(last) < 60 { return }
        registerPushWithAccount()
    }

    /// Pull-to-refresh on the host list: the account's Macs again, and every connection redialed.
    func refresh() async {
        autoConnectRefused = []
        lastAccountSyncAt = Date()
        for h in hosts { h.reconnect() }
        await account.loadMacs()
    }

    /// Connects to one of the account's Macs (onboarding and the host list).
    func connect(_ mac: DirectoryMac) async -> AccountModel.ConnectOutcome {
        guard let key = deviceKey else { return .failed(keyFailure ?? "This iPhone has no key.") }
        // Cancel any background auto-connect pass so it cannot race on Keychain Noise static keys.
        autoConnectTask?.cancel()
        await autoConnectTask?.value
        // Explicit user tap overrides any earlier manual-unpair skip or session refusal.
        unmarkManuallyUnpaired(mac.hostId)
        autoConnectRefused.remove(mac.hostId)
        // Already here (by QR or the account): admitting again would replace its working static.
        if hosts.contains(where: { $0.id == mac.hostId }) { return .connected }
        return await account.connect(mac, deviceKey: key, statics: store, switchTab: true)
    }

    /// Routes the directory lists for a Mac already on this iPhone (a Mac on a new network).
    private func learn(routes: [String], hostId: String) {
        guard let host = hosts.first(where: { $0.id == hostId }) else { return }
        // Through the connection, which stores it (`onHostChange`) when anything is new.
        Task { await host.connection.learn(routes: routes) }
    }

    /// Debug builds only (spec §4): `-AftermathSoftKeys YES` uses a software key kept in the
    /// Keychain, as the simulator has no Secure Enclave. Compiled out of Release.
    nonisolated static var useSoftKeys: Bool {
        #if DEBUG
        return UserDefaults.standard.bool(forKey: "AftermathSoftKeys") || !SecureEnclaveDeviceKey.isAvailable
        #else
        return false
        #endif
    }

    nonisolated static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    private func makeHost(_ paired: PairedHost) -> HostModel {
        let host = HostModel(paired: paired, key: deviceKey ?? SoftDeviceKey(), transport: transport, noise: .tcp(statics: store, relayTickets: account.relayTickets), waker: account.waker) { [store] updated in
            try? store.update(updated.hostId) { $0 = updated }
        }
        host.network(cellular: cellular)
        if deviceKey != nil { host.start() }
        if let token = PushCoordinator.shared.token { host.registerPush(token: token) }
        return host
    }

    // MARK: pairing

    /// `aftermath://pair?…` from the system Camera, `simctl openurl` or our scanner.
    func open(_ url: URL) {
        // `aftermath://auth/callback` belongs to a sign-in (its web session takes it), never a pairing.
        guard url.scheme == "aftermath", url.host != "auth" else { return }
        switch AppLink(url) {
        case let .thread(hostId, threadId, review):
            if hosts.contains(where: { $0.id == hostId }) { show(thread: OpenThread(hostId: hostId, threadId: threadId, review: review)) }
            return
        case let .newThread(hostId, projectId):
            guard let host = hosts.first(where: { $0.id == hostId }) ?? chosenHost else { return }
            openThread = nil
            choose(hostId: host.id)
            startThread = StartThread(hostId: host.id, projectId: host.id == hostId ? projectId : nil)
            return
        case nil: break
        }
        startPairing(text: url.absoluteString)
    }

    func addMac() {
        guard let key = deviceKey else { return }
        pairing = PairFlow(link: nil, key: key, transport: transport, owner: self)
    }

    func startPairing(text: String) {
        guard let key = deviceKey else { return }
        if let flow = pairing, flow.link == nil {
            flow.use(text)
        } else {
            let flow = PairFlow(link: nil, key: key, transport: transport, owner: self)
            pairing = flow
            flow.use(text)
        }
    }

    /// A finished pairing (QR) or account admission: stored, and its connection started.
    func paired(_ host: PairedHost, pushKey: SymmetricKey?, switchTab: Bool = true) {
        unmarkManuallyUnpaired(host.hostId)
        autoConnectRefused.remove(host.hostId)
        try? store.save(host)
        if let pushKey { try? store.savePushKey(pushKey, hostId: host.hostId) }
        if let old = hosts.first(where: { $0.id == host.hostId }) {
            old.stop()
            hosts.removeAll { $0.id == host.hostId }
        }
        hosts.append(makeHost(host))
        // The new Mac's chats show on explicit connect / first Mac; background auto-connect of a
        // second Mac does not hijack the active tab.
        if switchTab {
            choose(hostId: host.hostId)
        } else if chosenHostId == nil {
            chosenHostId = host.hostId
        }
        // Spec §5.3 step 4: after pairing, ask for notifications and register for push. During
        // the setup its own last step asks instead.
        if onboarding == nil { PushCoordinator.shared.requestPermission() }
        registerPushWithAccount()
    }

    // MARK: tabs

    /// The Mac the Chats and Board tabs show.
    var chosenHost: HostModel? {
        hosts.first { $0.id == chosenHostId } ?? hosts.first
    }

    /// Shows a Mac's chats (a Mac card on the Macs tab, a new pairing).
    func choose(hostId: String) {
        chosenHostId = hostId
        tab = .chats
    }

    /// A tapped notification (or a failed Approve / Deny): its Mac's chats, with the thread over them.
    func show(thread: OpenThread) {
        if hosts.contains(where: { $0.id == thread.hostId }) { choose(hostId: thread.hostId) }
        openThread = thread
    }

    /// Threads waiting for approval on every Mac (the count on the Chats tab).
    var waitingCount: Int {
        hosts.reduce(0) { $0 + $1.waitingCount }
    }

    var tabBarHidden: Bool { !tabBarHiders.isEmpty }

    // MARK: unpairing

    /// Ends the pairing on the host (`/unpair`), then forgets it here. Throws when the host can't
    /// be reached; `forget` then drops it here only.
    func unpair(_ host: HostModel) async throws {
        try await host.unpair()
        forget(host)
    }

    /// Drops a host from this iPhone: its connection, and its Keychain entries (the pairing and
    /// its push key). The device key stays: it is this iPhone's, not the host's.
    func forget(_ host: HostModel) {
        markManuallyUnpaired(host.id)
        host.stop()
        try? store.remove(host.id)
        host.outbox.clear()
        DraftStore.clear(host.id)
        Task { await ThreadCache.app.remove(host: host.id) }
        hosts.removeAll { $0.id == host.id }
        LiveCoordinator.shared.tidy(paired: hosts.map(\.id))
        if chosenHostId == host.id { chosenHostId = nil }
        // AFT-553: shrink the Worker's paired hostIds list promptly when a host is unpaired/removed.
        registerPushWithAccount()
    }

    // MARK: connections

    /// The app came back, or the network changed: a connection that still answers stays.
    func checkConnections(networkChanged: Bool = false) {
        for h in hosts { h.check(networkChanged: networkChanged, cellular: cellular) }
    }

    /// The app leaves the screen: what it read is written before iOS suspends it.
    func saveThreads() {
        let app = UIApplication.shared
        var id = UIBackgroundTaskIdentifier.invalid
        func end() {
            guard id != .invalid else { return }
            app.endBackgroundTask(id)
            id = .invalid
        }
        id = app.beginBackgroundTask { MainActor.assumeIsolated { end() } }
        Task {
            await ThreadCache.app.flush()
            end()
        }
    }

    /// Another network looks at the connections at once (spec §7.2). iOS also reports smaller changes
    /// (signal, 5G to LTE), many a minute on mobile data: those are not another network.
    func watchNetwork() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        var before: [String]?
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else {
                // Back after nothing: maybe another Wi-Fi, under the same interface.
                Task { @MainActor in if before != nil { before = [] } }
                return
            }
            let now = path.availableInterfaces.map(\.name) + path.gateways.map { "\($0)" }
            let wifi = path.availableInterfaces.contains { $0.type == .wifi || $0.type == .wiredEthernet }
            let cellular = !wifi && path.availableInterfaces.contains { $0.type == .cellular }
            Task { @MainActor in
                guard let self, before != now else { return }
                let first = before == nil
                before = now
                self.cellular = cellular
                if first { for h in self.hosts { h.network(cellular: cellular) } } else { self.checkConnections(networkChanged: true) }
            }
        }
        monitor.start(queue: DispatchQueue(label: "aftermath.path"))
        pathMonitor = monitor
    }
}

extension ThreadCache {
    /// The threads kept on this iPhone.
    static let app = ThreadCache.standard(build: [AppModel.appVersion, Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"].joined(separator: "-"))
}

/// A new thread asked for from outside the app.
struct StartThread: Equatable {
    let hostId: String
    let projectId: String?
}

/// The app's four tabs (Calm redesign 2), in the tab bar's order.
/// A board's project and column as the owner left them (`AppModel.boardPlaces`); nil column: the
/// board's suggested one.
struct BoardPlace: Equatable {
    var projectId: String?
    var column: BoardColumn?
}

enum AppTab: String, CaseIterable, Identifiable {
    case chats, board, macs, settings

    var id: String { rawValue }
}
