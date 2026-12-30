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
    /// When the Mac last sent `workspace` in this run; nil while it is the one saved on this iPhone.
    private(set) var workspaceAt: Date?
    /// Pre-indexed workspace derivations built once per snapshot so `ThreadScreen`, `ComposerBar`,
    /// `ThreadsView`, and tab badges read in O(1) instead of rescanning and re-sorting on every render.
    private(set) var threadsById: [String: ThreadSummary] = [:]
    private(set) var projectsById: [String: Project] = [:]
    /// The real projects; the home of the threads without one is `generalProject`.
    private(set) var projects: [Project] = []
    private(set) var generalProject: Project?
    /// The thread list, each thread with the ones it started, in order.
    private(set) var nodes: [ThreadNode] = []
    /// When the shown list left the Mac.
    private(set) var listAt: Date?
    private(set) var waitingCount = 0
    private(set) var runningCount = 0
    let connection: HostConnection
    /// Messages written while the Mac was away.
    let outbox: Outbox
    /// Wakes this host when it is a cloud host.
    @ObservationIgnored private let waker: CloudWaker?
    /// A cloud host without a connection: asleep, waking, or why it can't be woken.
    private var presence: CloudPresence?
    @ObservationIgnored private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private var pushTask: Task<Void, Never>?
    @ObservationIgnored private var glanceTask: Task<Void, Never>?

    nonisolated var id: String { connectionId }
    private nonisolated let connectionId: String

    /// `noise`: every connection to the host is a Noise session once this pairing registered (Noise spec).
    init(paired: PairedHost, key: any DeviceKey, transport: HostTransport, noise: NoiseSetup, waker: CloudWaker? = nil, onChange: @escaping @Sendable (PairedHost) -> Void) {
        self.paired = paired
        self.waker = waker
        connectionId = paired.hostId
        outbox = Outbox(hostId: paired.hostId)
        connection = HostConnection(host: paired, key: key, transport: transport, noise: noise)
        let conn = connection
        pushSettings = PushSettingsModel(
            read: {
                let permission = await PushCoordinator.permission()
                return PushSettingsState(answer: try await conn.connectedClient().pushPrefs(), permission: permission)
            },
            save: { try await conn.connectedClient().setPushPrefs($0) }
        )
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
        let hostId = id
        tasks.append(Task { [weak self] in
            await conn.start()
            for await s in conn.states() {
                self?.state = s
                self?.watchReach()
                await self?.watchCloud(s)
                // The pairing ended on the Mac: its threads leave this iPhone.
                if case .connected = s { self?.outbox.flush(on: conn) }
                if s == .unpaired { self?.outbox.clear() }
                if s == .unpaired { await ThreadCache.app.remove(host: hostId) }
            }
        })
        if let waker {
            tasks.append(Task { [weak self] in
                for await p in waker.presences(of: hostId) { self?.presence = p }
            })
        }
        tasks.append(Task { [weak self] in
            await ThreadCache.app.allow(host: hostId)
            guard let saved = await ThreadCache.app.savedWorkspace(host: hostId), let self, self.workspace == nil else { return }
            self.listAt = saved.savedAt
            self.show(saved.workspace)
        })
        tasks.append(Task { [weak self] in
            await conn.followWorkspace(
                apply: { ws in await MainActor.run { self?.applyWorkspace(ws) } },
                failed: { f in await MainActor.run { self?.workspaceError = f.message } }
            )
        })
        // What the lock screen may show, and the tokens to show it with, on every connection.
        tasks.append(Task {
            for await client in conn.clients() {
                if Task.isCancelled { return }
                _ = try? await client.call(RpcTag.setLiveActivity, LiveCoordinator.shared.registration(hostId: hostId))
            }
        })
        tasks.append(Task { [weak self] in
            await conn.followChatPrefs { prefs in await MainActor.run { self?.suggestNext = prefs.suggestNext } }
        })
        tasks.append(Task { [weak self] in
            await conn.followBots { all in await MainActor.run { self?.bots = all } }
        })
    }

    /// Its bots, or those shared with this person; nil: it has none to give.
    private(set) var bots: [Bot]?
    /// Someone no bot is shared with has the threads only.
    var hasBots: Bool { bots.map { !$0.isEmpty || paired.owner } ?? false }
    func bot(of threadId: String) -> Bot? { bots?.first { $0.threadId == threadId } }

    /// The host's Settings › Chat "Suggest next message" (AFT-539): on until the host says otherwise,
    /// as the desktop composer reads it.
    private(set) var suggestNext = true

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

    /// Settings changed what the lock screen shows; a host away now hears it once it connects.
    func saveLive() {
        guard isConnected else { return }
        let conn = connection
        let payload = LiveCoordinator.shared.registration(hostId: id)
        Task { _ = try? await conn.connectedClient().call(RpcTag.setLiveActivity, payload) }
    }

    /// What runs now, for the widgets: read once after a burst of changes.
    private func readGlance() {
        guard glanceTask == nil else { return }
        let conn = connection
        glanceTask = Task { [weak self] in
            try? await Task.sleep(for: Self.glancePause)
            self?.glanceTask = nil
            guard !Task.isCancelled, let glance = try? await conn.connectedClient().call(RpcTag.readGlance, as: Glance?.self) else { return }
            LiveCoordinator.shared.heard(glance)
        }
    }

    private static let glancePause: Duration = .seconds(2)

    /// Settings' "Notifications" group for this host (spec §7.3): `PushSettingsModel` holds the
    /// rules (reads never overwrite a save on its way, a failed reload keeps the switches, …).
    let pushSettings: PushSettingsModel

    var push: PushSettingsState { pushSettings.state }
    /// A switch the host refused to save, or a reload that failed under the shown switches.
    var pushError: String? { pushSettings.error }

    /// While the host is still connecting nothing is read (Loading…, not "Not connected.").
    func loadPush() async { await pushSettings.load(connecting: state == .connecting) }

    /// Flips one switch at once and saves it with `SetPushPrefs`; a refusal puts the old one back.
    func setPush(_ prefs: PushPrefs) async { await pushSettings.setPush(prefs) }

    func stop() {
        pushTask?.cancel()
        pushTask = nil
        reachTask?.cancel()
        reachTask = nil
        glanceTask?.cancel()
        glanceTask = nil
        for t in tasks { t.cancel() }
        tasks = []
        let (conn, waker, id) = (connection, self.waker, self.id)
        Task {
            await conn.stop()
            await waker?.back(id, conn)
        }
    }

    func check(networkChanged: Bool, cellular: Bool) {
        let conn = connection
        Task { await conn.checkNow(networkChanged: networkChanged, cellular: cellular) }
    }

    func network(cellular: Bool) {
        let conn = connection
        Task { await conn.network(cellular: cellular) }
    }

    /// What to say instead of "connecting" or "offline" while a cloud host sleeps or wakes.
    var cloud: CloudPresence? {
        switch state {
        case .connecting, .unreachable: return presence
        default: return nil
        }
    }

    /// An answer given now goes out: at once, or once the host is awake.
    var takesAnswers: Bool { isConnected || cloud?.answersLater == true }

    private func watchCloud(_ s: ConnectionState) async {
        guard let waker, paired.isCloud else { return }
        switch s {
        case .connecting, .unreachable: await waker.away(id, connection)
        case .connected, .updateNeeded, .unpaired, .stopped: await waker.back(id, connection)
        }
    }

    /// Wakes a cloud host: for "Wake" and what the person sends, never by itself (its time awake is
    /// billed). What went wrong shows as `cloud`.
    func wake() {
        guard let waker, paired.isCloud, !isConnected else { return }
        let (conn, id) = (connection, self.id)
        Task { try? await waker.wake(id, on: conn) }
    }

    /// The connection for something the person did, after waking the host when it sleeps.
    func readyClient() async throws -> RpcClient { try await connection.client(waking: waker) }

    /// How reachable the Mac is, as the screens say it: a short drop says nothing, a longer one shows
    /// "Connecting", and one that lasts offers something to do.
    enum Reach { case ready, connecting, slow }
    private(set) var reach = Reach.ready
    @ObservationIgnored private var reachTask: Task<Void, Never>?
    private static let quietDrop: Duration = .seconds(3)
    private static let slowAfter: Duration = .seconds(8)

    private func watchReach() {
        if (isConnected && workspaceAt != nil) || updateNeeded != nil || state == .unpaired {
            reachTask?.cancel()
            reachTask = nil
            reach = .ready
            return
        }
        guard reachTask == nil else { return }
        reachTask = Task { [weak self] in
            if self?.reach != .connecting {
                try? await Task.sleep(for: Self.quietDrop)
                guard !Task.isCancelled else { return }
                self?.reach = .connecting
            }
            try? await Task.sleep(for: Self.slowAfter)
            guard !Task.isCancelled else { return }
            self?.reach = .slow
        }
    }

    /// "Try again".
    func tryAgain() {
        if reach != .ready {
            reachTask?.cancel()
            reachTask = nil
            reach = .connecting
            watchReach()
        }
        reconnect()
    }

    func reconnect() {
        let conn = connection
        Task { await conn.reconnectNow() }
    }

    /// The words under the host's name (spec §7.3).
    var stateText: String {
        if let cloud { return cloud.label }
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

    private func applyWorkspace(_ ws: Workspace) {
        let before = threadsById.keys
        let first = workspaceAt == nil
        workspaceAt = Date()
        listAt = workspaceAt
        workspaceError = nil
        show(ws)
        readGlance()
        watchReach()
        let left = first || before.contains { threadsById[$0] == nil }
        let hostId = id
        Task {
            await ThreadCache.app.save(ws, host: hostId)
            // Deleted there, or no longer shared with this person: gone from here too.
            if left { await ThreadCache.app.keepOnly(threadsOf: ws, host: hostId) }
        }
    }

    private func show(_ ws: Workspace) {
        workspace = ws
        var byThread: [String: ThreadSummary] = [:]
        var byProject: [String: Project] = [:]
        byProject.reserveCapacity(ws.projects.count)
        var projectList: [Project] = []
        var general: Project?
        projectList.reserveCapacity(ws.projects.count)
        var waiting = 0
        var running = 0
        for entry in ws.projects {
            let project = entry.project
            byProject[project.id] = project
            if project.isGeneral { general = project } else { projectList.append(project) }
            for thread in entry.threads {
                byThread[thread.id] = thread
                guard !thread.hidden else { continue }
                // A shared bot waits for its owner, not for this person.
                if thread.status == .awaitingApproval, thread.bot == nil || paired.owner { waiting += 1 }
                if thread.status == .running { running += 1 }
            }
        }
        threadsById = byThread
        projectsById = byProject
        projects = projectList
        generalProject = general
        nodes = ThreadList.nodes(ws)
        waitingCount = waiting
        runningCount = running
    }

    func thread(_ id: String) -> ThreadSummary? {
        threadsById[id]
    }

    func project(for id: String?) -> Project? {
        guard let id else { return nil }
        return projectsById[id]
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

    /// Whether the Mac keeps threads where the owner puts them.
    var placesThreads: Bool { HostFeatures.placesThreads(contract: paired.contract) }

    /// A thread without a project is the owner's only: a guest works in the projects shared with them.
    var offersNoProject: Bool { paired.owner }

    /// "Unpair this iPhone": the signed `POST /unpair`; throws when the host can't be reached.
    func unpair() async throws {
        try await connection.unpair()
        await waker?.back(id, connection)
        for t in tasks { t.cancel() }
        tasks = []
        state = .unpaired
    }
}
