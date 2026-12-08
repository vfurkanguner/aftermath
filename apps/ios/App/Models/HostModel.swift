import AftermathKit
import Foundation
import Observation

/// One paired host: its connection state and its workspace (`WatchWorkspace`).
@MainActor
@Observable
final class HostModel: Identifiable {
    private(set) var paired: PairedHost
    private(set) var state: ConnectionState = .connecting
    private(set) var workspace: Workspace?
    private(set) var workspaceError: String?
    let connection: HostConnection
    @ObservationIgnored private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private var pushTask: Task<Void, Never>?

    nonisolated var id: String { connectionId }
    private nonisolated let connectionId: String

    /// `noise`: every connection to the host is a Noise session once this pairing registered (Noise spec).
    init(paired: PairedHost, key: any DeviceKey, transport: HostTransport, noise: NoiseSetup, onChange: @escaping @Sendable (PairedHost) -> Void) {
        self.paired = paired
        connectionId = paired.hostId
        connection = HostConnection(host: paired, key: key, transport: transport, noise: noise)
        let conn = connection
        Task {
            await conn.onHostChange { [weak self] updated in
                onChange(updated)
                Task { @MainActor in self?.paired = updated }
            }
        }
    }

    var name: String { paired.hostName }

    func start() {
        guard tasks.isEmpty else { return }
        let conn = connection
        tasks.append(Task { [weak self] in
            await conn.start()
            for await s in conn.states() {
                self?.state = s
            }
        })
        tasks.append(Task { [weak self] in
            await conn.followWorkspace(
                apply: { ws in await MainActor.run { self?.workspace = ws; self?.workspaceError = nil } },
                failed: { f in await MainActor.run { self?.workspaceError = f.message } }
            )
        })
    }

    /// Registers this phone's APNs token with the host on every connection (idempotent on the host;
    /// a new token replaces the old one). A newer token replaces the follower.
    func registerPush(token: Data) {
        pushTask?.cancel()
        let conn = connection
        let payload = PushRegistration.payload(token: token, sandbox: PushCoordinator.sandbox)
        pushTask = Task {
            for await client in conn.clients() {
                if Task.isCancelled { return }
                _ = try? await client.call(RpcTag.registerPush, payload)
            }
        }
    }

    /// Settings' "Notifications" group for this host (spec §7.3): read with `GetPushPrefs`.
    private(set) var push: PushSettingsState = .loading
    /// A switch the host refused to save, shown under the group until the next read.
    private(set) var pushError: String?

    func loadPush() async {
        let permission = await PushCoordinator.permission()
        do {
            let answer = try await connection.connectedClient().pushPrefs()
            push = PushSettingsState(answer: answer, permission: permission)
            pushError = nil
        } catch {
            push = .failed(Self.words(error))
        }
    }

    /// Flips one switch at once and saves it with `SetPushPrefs`; a refusal puts the old one back.
    func setPush(_ prefs: PushPrefs) async {
        guard case let .switches(old, denied) = push, old != prefs else { return }
        push = .switches(prefs, phoneDenied: denied)
        do {
            try await connection.connectedClient().setPushPrefs(prefs)
            pushError = nil
        } catch {
            if case .switches(prefs, _) = push { push = .switches(old, phoneDenied: denied) }
            pushError = "Couldn't save: " + Self.words(error)
        }
    }

    private static func words(_ error: Error) -> String {
        if case RpcFailure.disconnected = error { return "Not connected." }
        return (error as? RpcFailure)?.message ?? error.localizedDescription
    }

    func stop() {
        pushTask?.cancel()
        pushTask = nil
        for t in tasks { t.cancel() }
        tasks = []
        let conn = connection
        Task { await conn.stop() }
    }

    func reconnect() {
        let conn = connection
        Task { await conn.reconnectNow() }
    }

    /// The words under the host's name (spec §7.3).
    var stateText: String {
        switch state {
        case .connecting: return "Connecting…"
        case let .connected(route): return "Connected · \(route)"
        case let .unreachable(why): return "Unreachable · \(why)"
        case .updateNeeded(.appTooOld): return "Update this app"
        case .updateNeeded: return "Update Aftermath on \(name)"
        case .unpaired: return "No longer paired"
        case .stopped: return "Stopped"
        }
    }

    var isConnected: Bool {
        if case .connected = state { return true }
        return false
    }

    func thread(_ id: String) -> ThreadSummary? {
        workspace?.projects.lazy.flatMap(\.threads).first { $0.id == id }
    }

    /// The host's contract version as last read (Settings), nil before the first dial.
    var contract: String? { paired.contract }

    /// The contract-major mismatch, if any (the "Update Aftermath" banner).
    var updateNeeded: ContractCheck? {
        if case let .updateNeeded(check) = state { return check }
        return nil
    }

    /// "New chat" and "New card" (spec §12): only on a host that advertises them (contract ≥ 1.2,
    /// as last read; an older host on the same major keeps working without them).
    var offersNewChat: Bool { HostFeatures.newChat(contract: paired.contract) && updateNeeded == nil }

    /// The workspace's projects, in the host's order (the board's project picker).
    var projects: [Project] { workspace?.projects.map(\.project) ?? [] }

    /// "Unpair this iPhone": the signed `POST /unpair`; throws when the host can't be reached.
    func unpair() async throws {
        try await connection.unpair()
        for t in tasks { t.cancel() }
        tasks = []
        state = .unpaired
    }
}
