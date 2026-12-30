import Foundation

// Codable mirrors of the host's contracts (`packages/contracts`) that the phone reads. Tolerant on
// purpose (spec §3): unknown fields are ignored, optional ones may be missing, unknown literals
// fall back to a neutral value, and an unknown event type decodes as `.unknown` (shown as nothing).

/// RPC tags the phone uses.
public enum RpcTag {
    public static let getHostInfo = "GetHostInfo"
    public static let getHostRoutes = "GetHostRoutes"
    public static let watchWorkspace = "WatchWorkspace"
    public static let subscribeThread = "SubscribeThread"
    public static let sendMessage = "SendMessage"
    public static let queueMessage = "QueueMessage"
    public static let removeQueuedMessage = "RemoveQueuedMessage"
    public static let sendQueuedNow = "SendQueuedNow"
    public static let respondToApproval = "RespondToApproval"
    public static let interruptTurn = "InterruptTurn"
    public static let stopSubagent = "StopSubagent"
    public static let stopBackgroundJob = "StopBackgroundJob"
    public static let setThreadAgent = "SetThreadAgent"
    public static let editMessage = "EditMessage"
    public static let grantMedia = "GrantMedia"
    public static let watchBoard = "WatchBoard"
    /// iPhone M4: this phone's APNs registration (`{ token, env }`) and switches.
    public static let registerPush = "RegisterPush"
    public static let unregisterPush = "UnregisterPush"
    public static let setPushPrefs = "SetPushPrefs"
    public static let getPushPrefs = "GetPushPrefs"
    /// This phone's Live Activity: its tokens and what it wants to see; what runs now, for the widgets.
    public static let setLiveActivity = "SetLiveActivity"
    public static let readGlance = "ReadGlance"
    /// AFT-539: the host's app settings (owner only); the phone reads `chat.suggestNext`.
    public static let watchSettings = "WatchSettings"
    /// A thread's mode (`{ threadId, mode }`), from its next tool decision.
    public static let setPermissionMode = "SetPermissionMode"
    public static let setThreadPinned = "SetThreadPinned"
    public static let placeThread = "PlaceThread"
    public static let setThreadArchived = "SetThreadArchived"
    public static let setThreadTriage = "SetThreadTriage"
    public static let setThreadEffort = "SetThreadEffort"
    public static let renameThread = "RenameThread"
    public static let undoTurn = "UndoTurn"
    public static let watchBots = "WatchBots"
    public static let watchVaultKeys = "WatchVaultKeys"

    /// What the app asks every host by itself while it is open (`BACKGROUND_CALL` on the host): no
    /// sign that someone uses that one, so a cloud host still goes to sleep. An open chat is one.
    static let ambient: Set<String> = [getHostInfo, getHostRoutes, watchWorkspace, watchBoard, watchSettings, watchBots, registerPush, getPushPrefs, getNewChatOptions, setLiveActivity, readGlance]
}

/// `RegisterPush`'s payload (iPhone spec §6.5): the APNs token (hex) and its gateway.
public enum PushRegistration {
    public static func payload(token: Data, sandbox: Bool) -> JSONValue {
        .object(["token": .string(token.map { String(format: "%02x", $0) }.joined()), "env": .string(sandbox ? "sandbox" : "production")])
    }
}

/// The part of `WatchSettings`' `AppSettings` the phone reads: Settings › Chat (AFT-530).
/// `suggestNext` defaults on, as the host's `CHAT_DEFAULTS`; a missing or odd field reads as that.
public struct ChatPrefs: Decodable, Equatable, Sendable {
    public let suggestNext: Bool

    public init(suggestNext: Bool = true) { self.suggestNext = suggestNext }

    enum CodingKeys: String, CodingKey { case chat }
    enum ChatKeys: String, CodingKey { case suggestNext }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let chat = try? c.nestedContainer(keyedBy: ChatKeys.self, forKey: .chat)
        suggestNext = (try? chat?.decodeIfPresent(Bool.self, forKey: .suggestNext)) ?? true
    }
}

/// `GetHostInfo`: `{ contract: "<major>.<minor>", hostName }`.
public struct HostInfo: Codable, Equatable, Sendable {
    public let contract: String
    public let hostName: String
}

/// `GetHostRoutes`: a tailnet route the host hands its paired devices.
public struct HostRoute: Codable, Equatable, Sendable {
    public let kind: String
    public let address: String
    public let port: Int

    public var text: String { "\(address):\(port)" }
}

/// `"<major>.<minor>"` → major; nil when it isn't one.
public func contractMajor(_ text: String?) -> Int? {
    guard let text, let first = text.split(separator: ".").first else { return nil }
    return Int(first)
}

/// What a host's contract version means for this build (spec §3).
public enum ContractCheck: Equatable, Sendable {
    case ok
    /// The host is on an older major (or says none): "Update Aftermath on <host>".
    case hostTooOld
    /// The host is on a newer major: "Update this app".
    case appTooOld

    public init(contract: String?, ours: Int = Wire.contractMajor) {
        guard let major = contractMajor(contract) else { self = .hostTooOld; return }
        self = major == ours ? .ok : major < ours ? .hostTooOld : .appTooOld
    }
}

// MARK: workspace

public struct Project: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let path: String?
    public let createdAt: String?
    /// Card keys: the project's key ("AFT"), its cards' keys' prefix; nil from an older server.
    public let cardKey: String?
    /// "general": the Mac's built-in home of the threads without a project; nil for a real project.
    public var kind: String? = nil

    /// Holds the threads without a project: it has no board and is never offered as a project.
    public var isGeneral: Bool { kind == "general" }

    /// Its name in the thread list (the Mac's sidebar says "Daily threads" too).
    public var label: String { isGeneral ? "Daily threads" : name }
}

public enum ThreadStatus: String, Codable, Equatable, Sendable {
    case idle
    case running
    case awaitingApproval = "awaiting-approval"
    /// A status this build doesn't know: shown as idle.
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ThreadStatus(rawValue: raw) ?? .other
    }
}

public struct ThreadCardRef: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let column: String
    public let attention: String?
}

/// `QueuedMessage`: a message waiting for the running turn to end (sent by the host, in order).
public struct QueuedMessage: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let createdAt: String?

    public init(id: String, text: String, createdAt: String? = nil) {
        self.id = id
        self.text = text
        self.createdAt = createdAt
    }
}

/// `SubagentRun`: one of the running turn's subagents; `id` is the `Agent` call's tool call id.
public struct SubagentRun: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let description: String
    /// `running`, `done` or `failed` (anything else reads as not running).
    public let state: String

    public var isRunning: Bool { state == "running" }

    public init(id: String, description: String, state: String) {
        self.id = id
        self.description = description
        self.state = state
    }
}

/// Something of a thread's that goes on without it (`BackgroundJob`): a command, a subagent, a board job.
public struct BackgroundJob: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let command: String
    public let title: String?
    public let note: String?
    public let startedAt: String
    public let state: String

    public var isRunning: Bool { state == "running" }
    /// What it is, in the agent's words, else the command.
    public var name: String { title.flatMap { $0.isEmpty ? nil : $0 } ?? command }
}

/// The owner's mark on a thread: `done` or `later` (until a time, or until something changes in it).
public struct ThreadTriage: Codable, Equatable, Sendable {
    public let state: String
    public let at: String
    public let until: String?

    public init(state: String, at: String, until: String? = nil) {
        self.state = state
        self.at = at
        self.until = until
    }
}

public struct ThreadWorktree: Codable, Equatable, Sendable {
    public let branch: String
}

public struct ThreadSummary: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let projectId: String
    public let title: String
    public let model: String?
    /// AFT-642: the effort the thread's next turn runs with; nil: the model's default (or an older host).
    public let effort: String?
    /// The agent the thread runs (`AgentId`: `claude`, `codex`); nil from a payload without it.
    public let agent: String?
    /// The thread's `PermissionMode` (`SetPermissionMode` changes it); nil from a payload without it.
    public let permissionMode: ChatMode?
    public let status: ThreadStatus
    public let createdAt: String?
    public let updatedAt: String
    public let lastSeq: Int?
    public internal(set) var pinnedAt: String?
    /// Where the owner put it by hand in its part of the list, smallest first; nil: nowhere.
    public internal(set) var position: Int?
    public let parentThreadId: String?
    public let hidden: Bool
    public let card: ThreadCardRef?
    /// Messages waiting for the running turn, oldest first (empty when none).
    public let queue: [QueuedMessage]
    /// Why the queue waits for Send now (`failed`, `interrupted`, `unsent`); nil while it sends on its own.
    public let queuePaused: String?
    /// The running turn's subagents (empty when none).
    public let subagents: [SubagentRun]
    /// Its background jobs still running, oldest first.
    public let backgroundJobs: [BackgroundJob]
    /// Its last turn failed.
    public let lastTurnErrored: Bool
    /// The owner's Done or Later mark (read it with `mark(at:)`: it lapses).
    public let triage: ThreadTriage?
    /// Its own worktree; nil when it works in the project's folder.
    public let worktree: ThreadWorktree?
    /// The bot whose one conversation this is: it is listed with the bots.
    public let bot: String?
    /// What a bot's conversation waits with.
    public let waiting: ThreadWaiting?

    enum CodingKeys: String, CodingKey {
        case id, projectId, title, model, effort, agent, permissionMode, status, createdAt, updatedAt, lastSeq, pinnedAt, position, parentThreadId, hidden, card, queue, queuePaused, subagents, backgroundJobs, lastTurnErrored, triage, worktree, bot, waiting
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = try c.decode(String.self, forKey: .projectId)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        model = try? c.decodeIfPresent(String.self, forKey: .model)
        effort = try? c.decodeIfPresent(String.self, forKey: .effort)
        agent = try? c.decodeIfPresent(String.self, forKey: .agent)
        permissionMode = try? c.decodeIfPresent(ChatMode.self, forKey: .permissionMode)
        status = (try? c.decode(ThreadStatus.self, forKey: .status)) ?? .other
        createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
        lastSeq = try? c.decodeIfPresent(Int.self, forKey: .lastSeq)
        pinnedAt = try? c.decodeIfPresent(String.self, forKey: .pinnedAt)
        position = try? c.decodeIfPresent(Int.self, forKey: .position)
        parentThreadId = try? c.decodeIfPresent(String.self, forKey: .parentThreadId)
        hidden = (try? c.decodeIfPresent(Bool.self, forKey: .hidden)) ?? false
        card = try? c.decodeIfPresent(ThreadCardRef.self, forKey: .card)
        // One odd entry is dropped in a single decode pass, not the thread.
        queue = (try? c.decodeIfPresent(LossyArray<QueuedMessage>.self, forKey: .queue))?.elements ?? []
        queuePaused = try? c.decodeIfPresent(String.self, forKey: .queuePaused)
        subagents = (try? c.decodeIfPresent(LossyArray<SubagentRun>.self, forKey: .subagents))?.elements ?? []
        backgroundJobs = (try? c.decodeIfPresent(LossyArray<BackgroundJob>.self, forKey: .backgroundJobs))?.elements ?? []
        lastTurnErrored = (try? c.decodeIfPresent(Bool.self, forKey: .lastTurnErrored)) ?? false
        triage = try? c.decodeIfPresent(ThreadTriage.self, forKey: .triage)
        worktree = try? c.decodeIfPresent(ThreadWorktree.self, forKey: .worktree)
        bot = try? c.decodeIfPresent(String.self, forKey: .bot)
        waiting = try? c.decodeIfPresent(ThreadWaiting.self, forKey: .waiting)
    }

    public init(id: String, projectId: String, title: String, status: ThreadStatus, updatedAt: String, hidden: Bool = false, pinnedAt: String? = nil, position: Int? = nil, queue: [QueuedMessage] = [], queuePaused: String? = nil, subagents: [SubagentRun] = [], parentThreadId: String? = nil, lastTurnErrored: Bool = false, triage: ThreadTriage? = nil, bot: String? = nil, waiting: ThreadWaiting? = nil) {
        self.bot = bot
        self.waiting = waiting
        self.lastTurnErrored = lastTurnErrored
        self.triage = triage
        worktree = nil
        backgroundJobs = []
        self.queue = queue
        self.queuePaused = queuePaused
        self.subagents = subagents
        self.id = id
        self.projectId = projectId
        self.title = title
        model = nil
        effort = nil
        agent = nil
        permissionMode = nil
        self.status = status
        createdAt = nil
        self.updatedAt = updatedAt
        lastSeq = nil
        self.pinnedAt = pinnedAt
        self.position = position
        self.parentThreadId = parentThreadId
        self.hidden = hidden
        card = nil
    }
}

/// What a conversation asks, in a few words; `by`: someone a bot is shared with wants it.
public struct ThreadWaiting: Codable, Equatable, Sendable {
    public let text: String
    public let by: String?

    public init(text: String, by: String?) {
        self.text = text
        self.by = by
    }
}

public struct WorkspaceProject: Codable, Equatable, Sendable {
    public let project: Project
    public let threads: [ThreadSummary]

    enum CodingKeys: String, CodingKey { case project, threads }

    public init(project: Project, threads: [ThreadSummary]) {
        self.project = project
        self.threads = threads
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        project = try c.decode(Project.self, forKey: .project)
        // One thread that doesn't decode is dropped in a single decode pass, not the project.
        threads = (try? c.decode(LossyArray<ThreadSummary>.self, forKey: .threads))?.elements ?? []
    }
}

public struct Workspace: Codable, Equatable, Sendable {
    public let projects: [WorkspaceProject]

    public init(projects: [WorkspaceProject]) { self.projects = projects }

    enum CodingKeys: String, CodingKey { case projects }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projects = (try? c.decode(LossyArray<WorkspaceProject>.self, forKey: .projects))?.elements ?? []
    }
}

/// The Threads screen's sections (spec §7.3): one per project with visible threads, threads
/// waiting for approval first, then newest first. Hidden threads are left out, as the sidebar does.
public struct ThreadSection: Equatable, Sendable, Identifiable {
    public let project: Project
    public let threads: [ThreadSummary]
    public var id: String { project.id }
}

public extension Workspace {
    var sections: [ThreadSection] {
        projects.compactMap { entry in
            let visible = entry.threads.filter { !$0.hidden && $0.bot == nil }
            guard !visible.isEmpty else { return nil }
            let sorted = visible.enumerated().sorted { a, b in
                let wa = a.element.status == .awaitingApproval, wb = b.element.status == .awaitingApproval
                if wa != wb { return wa }
                if a.element.updatedAt != b.element.updatedAt { return a.element.updatedAt > b.element.updatedAt }
                return a.offset < b.offset
            }.map(\.element)
            return ThreadSection(project: entry.project, threads: sorted)
        }
    }
}

// MARK: thread events

/// `{ accountId, name, remote: true }`: the remote account that did something.
public struct Actor: Codable, Equatable, Sendable {
    public let accountId: String
    public let name: String
}

public struct AttachmentRef: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let mime: String?
    public let kind: String?
    public let size: Int?
}

public struct UsageModel: Codable, Equatable, Sendable {
    public let model: String
}

public struct UsageBody: Codable, Equatable, Sendable {
    public var inputTokens: Int
    public var outputTokens: Int
    public var costUsd: Double?
    public var cacheReadTokens: Int?
    public var cacheCreationTokens: Int?
    public var model: String?
    public var models: [UsageModel]?
    public var durationMs: Int?

    public init(inputTokens: Int, outputTokens: Int, costUsd: Double? = nil, cacheReadTokens: Int? = nil, cacheCreationTokens: Int? = nil, model: String? = nil, models: [UsageModel]? = nil, durationMs: Int? = nil) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.costUsd = costUsd
        self.cacheReadTokens = cacheReadTokens
        self.cacheCreationTokens = cacheCreationTokens
        self.model = model
        self.models = models
        self.durationMs = durationMs
    }
}

/// `allowAlways`: `true`, `false` or `"folder"`.
public enum AllowAlways: Codable, Equatable, Sendable {
    case no
    case yes
    case folder

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let b = try? c.decode(Bool.self) { self = b ? .yes : .no; return }
        self = (try? c.decode(String.self)) == "folder" ? .folder : .no
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .no: try c.encode(false)
        case .yes: try c.encode(true)
        case .folder: try c.encode("folder")
        }
    }
}

/// A thread event's body. Unknown types are `.unknown(type)`, folded as nothing.
public enum EventBody: Equatable, Sendable {
    /// `cause`: what set a bot off, when nobody wrote.
    case userMessage(text: String, attachments: [AttachmentRef], cause: BotCause? = nil)
    case turnStarted
    case session(sessionId: String)
    case textDelta(partId: String, text: String, parent: String?)
    case reasoningDelta(partId: String, text: String, parent: String?)
    case toolCall(toolCallId: String, name: String, input: JSONValue, parent: String?)
    case toolResult(toolCallId: String, output: String, isError: Bool)
    case approvalRequest(requestId: String, toolCallId: String?, toolName: String, input: JSONValue, reason: String, path: String?, allowAlways: AllowAlways, folder: String?, app: Bool)
    case approvalResolved(requestId: String, decision: String, answers: [String: String]?, mode: String?, feedback: String?)
    case usage(UsageBody)
    case turnCompleted
    case turnFailed(message: String, reason: String?, accountId: String?)
    case turnInterrupted(reason: String)
    case notice(text: String)
    case mcpApp(toolCallId: String, server: String, resourceUri: String)
    /// AFT-530: the suggested next message, written under the ended turn's id. Never a part.
    case suggestion(text: String)
    /// The owner edited an earlier message: the turns from that one on were taken back.
    case turnsRewound(fromTurnId: String)
    /// The files the turn changed, just before it ended.
    case turnChanges(TurnChanges)
    /// They were put back.
    case turnUndone
    /// Another chat asked about this one: a note, never a part.
    case peerAsked(PeerAsked)
    case unknown(String)
}

/// Another chat's question about this one, and what it was told.
public struct PeerAsked: Codable, Equatable, Sendable {
    /// The chat that asked, its title and agent then: it may be gone since.
    public let threadId: String
    public let title: String
    public let agent: String
    public let question: String
    public let answer: String
    public let answeredBy: String
    /// Why the answer is partial; nil for a whole one.
    public let incomplete: String?
}

/// The files that differ between a turn's start and its end. `undo`: the Mac can put them back.
public struct TurnChanges: Codable, Equatable, Sendable {
    public struct File: Codable, Equatable, Sendable, Identifiable {
        public let path: String
        /// `added`, `modified` or `deleted`.
        public let status: String
        /// Lines; nil for a file that is not text.
        public let additions: Int?
        public let deletions: Int?
        public var id: String { path }
    }

    public let files: [File]
    /// Files past the ones listed.
    public let more: Int?
    public let undo: Bool

    public var count: Int { files.count + (more ?? 0) }
}

public struct ThreadEvent: Decodable, Equatable, Sendable {
    public let threadId: String
    public let seq: Int
    public let turnId: String
    public let at: String?
    public let actor: Actor?
    public let body: EventBody

    public init(threadId: String = "t", seq: Int, turnId: String, at: String? = nil, actor: Actor? = nil, body: EventBody) {
        self.threadId = threadId
        self.seq = seq
        self.turnId = turnId
        self.at = at
        self.actor = actor
        self.body = body
    }

    enum CodingKeys: String, CodingKey { case threadId, seq, turnId, at, actor, body }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadId = try c.decode(String.self, forKey: .threadId)
        seq = try c.decode(Int.self, forKey: .seq)
        turnId = (try? c.decode(String.self, forKey: .turnId)) ?? ""
        at = try? c.decodeIfPresent(String.self, forKey: .at)
        actor = try? c.decodeIfPresent(Actor.self, forKey: .actor)
        let raw = (try? c.decode(JSONValue.self, forKey: .body)) ?? .null
        body = EventBody.parse(raw)
    }
}

/// AFT-651: the `agent-switched` divider's words, as the web chat says them.
public func agentSwitchedText(from: String, fromModel: String, to: String, toModel: String, recent: Int, summarized: Int) -> String {
    func agent(_ id: String) -> String {
        switch id {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "antigravity": return "Antigravity"
        case "muse": return "Muse"
        case "opencode": return "OpenCode"
        case "copilot": return "GitHub Copilot"
        case "cursor": return "Cursor"
        case "grok": return "Grok"
        case "kiro": return "Kiro"
        case "pi": return "Pi"
        default: return id
        }
    }
    func model(_ id: String) -> String { id == "default" || id.isEmpty ? "Default" : id }
    let turns = recent == 1 ? "turn" : "turns"
    let handed = recent + summarized == 0
        ? "no earlier turns to hand over"
        : summarized == 0 ? "context handed over (last \(recent) \(turns))" : "context handed over (summary + last \(recent) \(turns))"
    return "Switched from \(agent(from)) · \(model(fromModel)) to \(agent(to)) · \(model(toModel)) · \(handed)"
}

extension EventBody {
    /// Reads a body; any type or required field this build can't read gives `.unknown`.
    static func parse(_ b: JSONValue) -> EventBody {
        let type = b["type"]?.stringValue ?? ""
        func s(_ k: String) -> String? { b[k]?.stringValue }
        switch type {
        case "user-message":
            guard let text = s("text") else { break }
            let attachments: [AttachmentRef] = {
                guard case let .array(items)? = b["attachments"] else { return [] }
                return items.compactMap { try? $0.decode(AttachmentRef.self) }
            }()
            return .userMessage(text: text, attachments: attachments, cause: BotCause(b["cause"]))
        case "turn-started": return .turnStarted
        case "session":
            guard let id = s("sessionId") else { break }
            return .session(sessionId: id)
        case "text-delta", "reasoning-delta":
            guard let partId = s("partId"), let text = s("text") else { break }
            return type == "text-delta"
                ? .textDelta(partId: partId, text: text, parent: s("parentToolCallId"))
                : .reasoningDelta(partId: partId, text: text, parent: s("parentToolCallId"))
        case "tool-call":
            guard let id = s("toolCallId"), let name = s("name") else { break }
            return .toolCall(toolCallId: id, name: name, input: b["input"] ?? .null, parent: s("parentToolCallId"))
        case "tool-result":
            guard let id = s("toolCallId") else { break }
            return .toolResult(toolCallId: id, output: s("output") ?? b["output"]?.compactText ?? "", isError: b["isError"]?.boolValue ?? false)
        case "approval-request":
            guard let requestId = s("requestId"), let toolName = s("toolName") else { break }
            let allow = (try? (b["allowAlways"] ?? .bool(false)).decode(AllowAlways.self)) ?? .no
            return .approvalRequest(requestId: requestId, toolCallId: s("toolCallId"), toolName: toolName, input: b["input"] ?? .null, reason: s("reason") ?? "ask-mode", path: s("path"), allowAlways: allow, folder: s("folder"), app: b["app"]?.boolValue == true)
        case "approval-resolved":
            guard let requestId = s("requestId") else { break }
            let answers: [String: String]? = {
                guard case let .object(o)? = b["answers"] else { return nil }
                return o.compactMapValues(\.stringValue)
            }()
            return .approvalResolved(requestId: requestId, decision: s("decision") ?? "cancelled", answers: answers, mode: s("mode"), feedback: s("feedback"))
        case "usage":
            guard let usage = try? b.decode(UsageBody.self) else { break }
            return .usage(usage)
        case "turn-completed": return .turnCompleted
        case "turns-rewound":
            guard let from = s("fromTurnId") else { break }
            return .turnsRewound(fromTurnId: from)
        case "turn-changes":
            guard let changes = try? b.decode(TurnChanges.self) else { break }
            return .turnChanges(changes)
        case "turn-undone": return .turnUndone
        case "peer-asked":
            guard let asked = try? b.decode(PeerAsked.self) else { break }
            return .peerAsked(asked)
        case "turn-failed": return .turnFailed(message: s("message") ?? "", reason: s("reason"), accountId: s("accountId"))
        case "turn-interrupted": return .turnInterrupted(reason: s("reason") ?? "user")
        case "notice":
            guard let text = s("text") else { break }
            return .notice(text: text)
        case "agent-switched":
            // AFT-651: the chat switched agent before this turn: shown as the turn's line.
            guard let from = s("fromAgent"), let to = s("toAgent") else { break }
            return .notice(text: agentSwitchedText(
                from: from, fromModel: s("fromModel") ?? "", to: to, toModel: s("toModel") ?? "",
                recent: Int(b["recentTurns"]?.numberValue ?? 0), summarized: Int(b["summarizedTurns"]?.numberValue ?? 0)))
        case "mcp-app":
            guard let id = s("toolCallId"), let server = s("server"), let uri = s("resourceUri") else { break }
            return .mcpApp(toolCallId: id, server: server, resourceUri: uri)
        case "suggestion":
            guard let text = s("text") else { break }
            return .suggestion(text: text)
        default: break
        }
        return .unknown(type)
    }
}
