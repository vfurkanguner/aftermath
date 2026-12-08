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
    private(set) var deviceKey: (any DeviceKey)?
    private(set) var keyFailure: String?
    private(set) var hosts: [HostModel] = []
    var pairing: PairFlow?
    /// With one host the app opens on its threads; this shows the host list instead.
    var showHostList = false
    @ObservationIgnored private var pathMonitor: NWPathMonitor?

    /// A notification tapped (or an action that failed): the thread to open.
    var openThread: OpenThread?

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
        hosts = store.hosts().sorted { $0.pairedAt < $1.pairedAt }.map(makeHost)
        let push = PushCoordinator.shared
        push.onToken = { [weak self] token in
            for host in self?.hosts ?? [] { host.registerPush(token: token) }
        }
        push.onOpenThread = { [weak self] hostId, threadId in self?.openThread = OpenThread(hostId: hostId, threadId: threadId) }
        if let pending = push.takePendingOpen() { openThread = OpenThread(hostId: pending.hostId, threadId: pending.threadId) }
        if !hosts.isEmpty { push.requestPermission() }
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

    static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    private func makeHost(_ paired: PairedHost) -> HostModel {
        let host = HostModel(paired: paired, key: deviceKey ?? SoftDeviceKey(), transport: transport, noise: .tcp(statics: store)) { [store] updated in
            try? store.update(updated.hostId) { $0 = updated }
        }
        if deviceKey != nil { host.start() }
        if let token = PushCoordinator.shared.token { host.registerPush(token: token) }
        return host
    }

    // MARK: pairing

    /// `aftermath://pair?…` from the system Camera, `simctl openurl` or our scanner.
    func open(_ url: URL) {
        guard url.scheme == "aftermath" else { return }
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

    /// A finished pairing: stored, and its connection started.
    func paired(_ host: PairedHost, pushKey: SymmetricKey) {
        try? store.save(host)
        try? store.savePushKey(pushKey, hostId: host.hostId)
        if let old = hosts.first(where: { $0.id == host.hostId }) {
            old.stop()
            hosts.removeAll { $0.id == host.hostId }
        }
        hosts.append(makeHost(host))
        showHostList = false
        // Spec §5.3 step 4: after pairing, ask for notifications and register for push.
        PushCoordinator.shared.requestPermission()
    }

    // MARK: unpairing

    /// Settings (spec §7.3).
    var showSettings = false

    /// Ends the pairing on the host (`/unpair`), then forgets it here. Throws when the host can't
    /// be reached; `forget` then drops it here only.
    func unpair(_ host: HostModel) async throws {
        try await host.unpair()
        forget(host)
    }

    /// Drops a host from this iPhone: its connection, and its Keychain entries (the pairing and
    /// its push key). The device key stays: it is this iPhone's, not the host's.
    func forget(_ host: HostModel) {
        host.stop()
        try? store.remove(host.id)
        hosts.removeAll { $0.id == host.id }
        if hosts.count <= 1 { showHostList = false }
    }

    // MARK: connections

    func reconnectAll() {
        for h in hosts { h.reconnect() }
    }

    /// A network change redials at once (spec §7.2).
    func watchNetwork() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        var first = true
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in
                if first { first = false; return }
                self?.reconnectAll()
            }
        }
        monitor.start(queue: DispatchQueue(label: "aftermath.path"))
        pathMonitor = monitor
    }
}
