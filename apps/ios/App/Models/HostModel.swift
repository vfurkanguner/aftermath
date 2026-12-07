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

    nonisolated var id: String { connectionId }
    private nonisolated let connectionId: String

    init(paired: PairedHost, key: any DeviceKey, transport: HostTransport, onChange: @escaping @Sendable (PairedHost) -> Void) {
        self.paired = paired
        connectionId = paired.hostId
        connection = HostConnection(host: paired, key: key, transport: transport)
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

    func stop() {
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
}
