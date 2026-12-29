import Foundation

// Starting work from the phone (iPhone spec §12): a new chat (`CreateThread`, then its first
// `SendMessage`) and a new card (`CreateCard` into Backlog or To do, never started from here). The
// sheet's choices come from the host (`GetNewChatOptions`, contract 1.2), with the Mac composer's
// defaults. Mirrors `packages/contracts/src/rpc.ts` and `board.ts`, tolerant as every mirror here.

public extension RpcTag {
    static let getNewChatOptions = "GetNewChatOptions"
    static let createThread = "CreateThread"
    static let createCard = "CreateCard"
    static let beginAttachment = "BeginAttachment"
    static let appendAttachmentChunk = "AppendAttachmentChunk"
    static let commitAttachment = "CommitAttachment"
    static let discardAttachment = "DiscardAttachment"
}

/// `"<major>.<minor>"` → minor; nil when it isn't one.
public func contractMinor(_ text: String?) -> Int? {
    guard let text else { return nil }
    let parts = text.split(separator: ".")
    guard parts.count >= 2 else { return nil }
    return Int(parts[1])
}

/// What a host on our major offers, by its minor (spec §3: the phone hides what an older host lacks).
public enum HostFeatures {
    /// The contract minor that brought `GetNewChatOptions`.
    public static let newChatMinor = 2

    /// "New chat" and "New card": a host on our major at 1.2 or later.
    public static func newChat(contract: String?, ours: Int = Wire.contractMajor) -> Bool {
        guard contractMajor(contract) == ours, let minor = contractMinor(contract) else { return false }
        return minor >= newChatMinor
    }

    /// Threads sorted by hand (`PlaceThread`): 1.3 or later.
    public static func placesThreads(contract: String?, ours: Int = Wire.contractMajor) -> Bool {
        contractMajor(contract) == ours && (contractMinor(contract) ?? 0) >= 3
    }
}

// MARK: options

/// `PermissionMode`. A card takes `auto` or `ask` only (`CardPermissionMode`).
public enum ChatMode: String, Codable, CaseIterable, Equatable, Sendable, Identifiable {
    case auto
    case ask
    case plan

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .auto: return "Auto"
        case .ask: return "Ask"
        case .plan: return "Plan"
        }
    }

    public static let forCards: [ChatMode] = [.auto, .ask]
}

/// `AgentModel`.
public struct ModelOption: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    /// AFT-642: the efforts the model takes (nil: none, or an older host) and the one it uses unasked.
    public let efforts: [String]?
    public let defaultEffort: String?

    public init(id: String, label: String, efforts: [String]? = nil, defaultEffort: String? = nil) {
        self.id = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
    }
}

/// `AgentInfo`: an agent with its models in picker order. A model that doesn't decode is dropped.
public struct AgentOption: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let models: [ModelOption]

    public init(id: String, label: String, models: [ModelOption]) {
        self.id = id
        self.label = label
        self.models = models
    }

    enum CodingKeys: String, CodingKey { case id, label, models }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = (try? c.decode(String.self, forKey: .label)) ?? id
        models = ((try? c.decode([JSONValue].self, forKey: .models)) ?? []).compactMap { try? $0.decode(ModelOption.self) }
    }
}

/// `NewChatAccount`: an account a chat may run on.
public struct AccountOption: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let label: String
    public let isDefault: Bool
    /// `ok`, `unknown` or `needs-login` (anything else reads as `unknown`).
    public let status: String

    public init(id: String, kind: String, label: String, isDefault: Bool, status: String = "ok") {
        self.id = id
        self.kind = kind
        self.label = label
        self.isDefault = isDefault
        self.status = status
    }

    enum CodingKeys: String, CodingKey { case id, kind, label, isDefault, status }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        label = (try? c.decode(String.self, forKey: .label)) ?? id
        isDefault = (try? c.decode(Bool.self, forKey: .isDefault)) ?? false
        status = (try? c.decode(String.self, forKey: .status)) ?? "unknown"
    }

    public var needsLogin: Bool { status == "needs-login" }
}

/// The sheet's choices: what `CreateThread` / `CreateCard` are sent. Kept in a draft.
public struct ChatChoice: Codable, Equatable, Sendable {
    public var agent: String
    public var model: String
    /// nil: the host's default account of the agent's kind (also a non-owner's only choice).
    public var accountId: String?
    public var mode: ChatMode
    public var worktree: Bool
    /// How hard the model thinks; nil: its own default.
    public var effort: String?

    public init(agent: String, model: String, accountId: String? = nil, mode: ChatMode = .auto, worktree: Bool = false, effort: String? = nil) {
        self.agent = agent
        self.model = model
        self.accountId = accountId
        self.mode = mode
        self.worktree = worktree
        self.effort = effort
    }
}

/// `NewChatOptions`: the host's agents and accounts, and the Mac composer's defaults.
public struct NewChatOptions: Decodable, Equatable, Sendable {
    public let agents: [AgentOption]
    public let accounts: [AccountOption]
    public let defaults: ChatChoice

    public init(agents: [AgentOption], accounts: [AccountOption], defaults: ChatChoice) {
        self.agents = agents
        self.accounts = accounts
        self.defaults = defaults
    }

    enum CodingKeys: String, CodingKey { case agents, accounts, defaults }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        agents = ((try? c.decode([JSONValue].self, forKey: .agents)) ?? []).compactMap { try? $0.decode(AgentOption.self) }
        accounts = ((try? c.decode([JSONValue].self, forKey: .accounts)) ?? []).compactMap { try? $0.decode(AccountOption.self) }
        let d = (try? c.decode(JSONValue.self, forKey: .defaults)) ?? .null
        let agent = d["agent"]?.stringValue ?? agents.first?.id ?? "claude"
        let model = d["model"]?.stringValue ?? agents.first { $0.id == agent }?.models.first?.id ?? "default"
        defaults = ChatChoice(
            agent: agent,
            model: model,
            accountId: nil,
            mode: d["permissionMode"]?.stringValue.flatMap(ChatMode.init(rawValue:)) ?? .auto,
            worktree: d["worktree"]?.boolValue ?? false
        )
    }

    public func agent(_ id: String) -> AgentOption? { agents.first { $0.id == id } }

    /// The live accounts of `agent`'s kind, in the host's order.
    public func accounts(of agent: String) -> [AccountOption] { accounts.filter { $0.kind == agent } }

    /// The account a choice runs on (the web's `resolveDraftAccount`): the chosen one while it is
    /// still one of the agent's, else the default, else the first; nil when the host lists none.
    public func account(for choice: ChatChoice) -> AccountOption? {
        let ofKind = accounts(of: choice.agent)
        return ofKind.first { $0.id == choice.accountId } ?? ofKind.first { $0.isDefault } ?? ofKind.first
    }

    /// The defaults, with the default account picked.
    public var initialChoice: ChatChoice {
        var c = defaults
        c.accountId = account(for: c)?.id
        return c
    }

    /// A kept choice made valid against what the host offers now: a gone agent falls back to the
    /// defaults, a gone model to the agent's first, a gone account to the default one.
    public func resolve(_ kept: ChatChoice?) -> ChatChoice {
        guard var c = kept, let agent = agent(c.agent) else { return initialChoice }
        if !agent.models.isEmpty, !agent.models.contains(where: { $0.id == c.model }) { c.model = agent.models[0].id }
        if let e = c.effort, agent.models.first(where: { $0.id == c.model })?.efforts?.contains(e) != true { c.effort = nil }
        c.accountId = account(for: c)?.id
        return c
    }
}

// MARK: drafts

/// A new chat's draft (spec §12: it survives the app going to the background). Attachments are kept
/// by the app as files next to it; the draft names them.
public struct NewChatDraft: Codable, Equatable, Sendable {
    public private(set) var projectId: String?
    /// "No project" was picked; nil otherwise, so a nil `projectId` alone means nothing is picked yet.
    public private(set) var withoutProject: Bool?
    public var text: String
    public var choice: ChatChoice?
    public var attachments: [DraftAttachment]

    public init(projectId: String? = nil, text: String = "", choice: ChatChoice? = nil, attachments: [DraftAttachment] = []) {
        self.projectId = projectId
        self.text = text
        self.choice = choice
        self.attachments = attachments
    }

    public var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty }

    /// Send needs a project (or "No project" picked) and words or a picture.
    public var canSend: Bool { (projectId != nil || withoutProject == true) && !isEmpty }

    /// A project, or nil for "No project".
    public mutating func pick(_ projectId: String?) {
        self.projectId = projectId
        withoutProject = projectId == nil ? true : nil
    }

    /// Back to nothing picked (the project is gone).
    public mutating func unpick() {
        projectId = nil
        withoutProject = nil
    }

    /// Nothing picked yet: the first project; on a Mac with none, no project where that is allowed.
    public mutating func pickDefault(projects: [String], mayGoWithout: Bool) {
        guard projectId == nil, withoutProject != true else { return }
        if let first = projects.first { pick(first) } else if mayGoWithout { pick(nil) }
    }
}

/// A picked photo or file, kept until it is sent: its file (in the app's drafts folder) and how it
/// uploads. `size` is nil on a draft kept before files could be picked (then the file's size is read).
public struct DraftAttachment: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let file: String
    public let name: String
    public let mime: String
    public var size: Int?

    public init(id: String = UUID().uuidString, file: String, name: String, mime: String, size: Int? = nil) {
        self.id = id
        self.file = file
        self.name = name
        self.mime = mime
        self.size = size
    }

    /// The kind it is declared as (the host judges again by the bytes): what its chip draws.
    public var kind: String { AttachmentKinds.declared(mime: mime, name: name) }

    /// A photo shows as a thumbnail; anything else as a file chip.
    public var isImage: Bool { kind == "image" }
}

/// `CreateCard`'s columns.
public enum NewCardColumn: String, Codable, CaseIterable, Equatable, Sendable, Identifiable {
    case backlog
    case todo

    public var id: String { rawValue }
    public var label: String { self == .backlog ? "Backlog" : "To do" }
}

/// A new card's draft.
public struct NewCardDraft: Codable, Equatable, Sendable {
    public var projectId: String?
    public var column: NewCardColumn
    public var title: String
    public var description: String
    public var choice: ChatChoice?

    public init(projectId: String? = nil, column: NewCardColumn = .backlog, title: String = "", description: String = "", choice: ChatChoice? = nil) {
        self.projectId = projectId
        self.column = column
        self.title = title
        self.description = description
        self.choice = choice
    }

    public var isEmpty: Bool {
        title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The host wants a 1..120-character title.
    public var canCreate: Bool {
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return projectId != nil && !t.isEmpty && t.count <= NewChat.cardTitleMax
    }

    /// Where the app keeps a card draft: one per host and project, so a half-written card in one
    /// project survives opening '+' on another project's board.
    public static func storeKey(hostId: String, projectId: String) -> String {
        "draft.newCard.\(hostId).\(projectId)"
    }

    /// Where a card draft was kept before it was one per project: one per host. Read once, then removed.
    public static func legacyStoreKey(hostId: String) -> String {
        "draft.newCard.\(hostId)"
    }

    /// The host's last column and agent/model choice (no text): what a project with no draft starts from.
    public static func seedStoreKey(hostId: String) -> String {
        "draft.newCardSeed.\(hostId)"
    }

    /// This draft's column and choice only, as the seed for another project's first draft.
    public var seed: NewCardDraft { NewCardDraft(column: column, choice: choice) }

    /// A project's first draft: empty text, the column and choice of `seed` (the host's last draft).
    public static func fresh(projectId: String, seed: NewCardDraft?) -> NewCardDraft {
        NewCardDraft(projectId: projectId, column: seed?.column ?? .backlog, choice: seed?.choice)
    }

    /// What a legacy one-per-host draft becomes: `move` goes to its project's key when it holds text
    /// and that project has no draft of its own yet (never overwriting a newer one); `seed` keeps its
    /// column and choice for projects without a draft.
    public static func migrate(legacy: NewCardDraft, projectHasDraft: (String) -> Bool) -> (move: NewCardDraft?, seed: NewCardDraft) {
        guard let projectId = legacy.projectId, !legacy.isEmpty, !projectHasDraft(projectId) else { return (nil, legacy.seed) }
        return (legacy, legacy.seed)
    }
}

// MARK: calls

/// One new-chat or new-card RPC, as a tag and a payload (tested without a host).
public enum NewChatCall: Equatable, Sendable {
    case options
    case createThread(projectId: String?, title: String, choice: ChatChoice)
    case send(threadId: String, text: String, attachmentIds: [String])
    case createCard(projectId: String, column: NewCardColumn, title: String, description: String, choice: ChatChoice)

    public var tag: String {
        switch self {
        case .options: return RpcTag.getNewChatOptions
        case .createThread: return RpcTag.createThread
        case .send: return RpcTag.sendMessage
        case .createCard: return RpcTag.createCard
        }
    }

    public var payload: JSONValue {
        switch self {
        case .options:
            return .object([:])
        case let .createThread(projectId, title, choice):
            var o: [String: JSONValue] = [
                "agent": .string(choice.agent),
                "model": .string(choice.model),
                "permissionMode": .string(choice.mode.rawValue),
                "title": .string(title),
            ]
            // Left out: a thread without a project.
            if let projectId { o["projectId"] = .string(projectId) }
            if let a = choice.accountId { o["accountId"] = .string(a) }
            if let e = choice.effort { o["effort"] = .string(e) }
            // As the Mac: the key only when on, so a plain chat is today's create.
            // Without a project there is no repository to make one from.
            if choice.worktree, projectId != nil { o["worktree"] = .bool(true) }
            return .object(o)
        case let .send(threadId, text, attachmentIds):
            var o: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
            if !attachmentIds.isEmpty { o["attachmentIds"] = .array(attachmentIds.map { .string($0) }) }
            return .object(o)
        case let .createCard(projectId, column, title, description, choice):
            var o: [String: JSONValue] = [
                "projectId": .string(projectId),
                "column": .string(column.rawValue),
                "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)),
                "agent": .string(choice.agent),
                "model": .string(choice.model),
                // Plan mode is not for cards: a plan choice makes an asking card.
                "permissionMode": .string(choice.mode == .plan ? ChatMode.ask.rawValue : choice.mode.rawValue),
            ]
            let d = description.trimmingCharacters(in: .whitespacesAndNewlines)
            if !d.isEmpty { o["description"] = .string(d) }
            if let a = choice.accountId { o["accountId"] = .string(a) }
            return .object(o)
        }
    }
}

/// What Send did: the thread exists; `sendError` says the first message didn't go (the thread's
/// composer then keeps the words).
public struct NewChatResult: Equatable, Sendable {
    public let threadId: String
    public let turnId: String?
    public let sendError: RpcFailure?
}

public enum NewChat {
    public static let promptTitleMax = 60
    public static let cardTitleMax = 120
    /// `MAX_ATTACHMENTS_PER_MESSAGE`.
    public static let maxAttachments = 10
    public static let attachmentsFull = "Up to \(maxAttachments) attachments per message"
    static let fallbackTitle = "New chat"
    static let placeholder = try! NSRegularExpression(pattern: #"\[(?:Image|Pasted text|File|Video) #\d+[^\]]*\]"#, options: [.caseInsensitive])

    /// `titleFromPrompt`: the first non-empty line, placeholders left out, cut to 60, or "New chat".
    public static func title(from text: String) -> String {
        for raw in text.components(separatedBy: "\n") {
            let line = raw.hasSuffix("\r") ? String(raw.dropLast()) : raw
            let ns = line as NSString
            let cleared = placeholder.stringByReplacingMatches(in: line, range: NSRange(location: 0, length: ns.length), withTemplate: " ")
            let collapsed = cleared.replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression).trimmingCharacters(in: CharacterSet(charactersIn: " \t"))
            // JS `slice(0, 60)` counts UTF-16 units; a cut through a surrogate pair cuts by characters.
            if !collapsed.isEmpty { return String(collapsed.utf16.prefix(promptTitleMax)) ?? String(collapsed.prefix(promptTitleMax)) }
        }
        return fallbackTitle
    }

    public static func options(via client: RpcClient) async throws -> NewChatOptions {
        try await client.call(RpcTag.getNewChatOptions, as: NewChatOptions.self)
    }

    /// Send: `CreateThread`, then the first `SendMessage`. A failed create throws (nothing was made);
    /// a failed first message is returned with the thread, as the Mac does.
    public static func start(text: String, projectId: String?, choice: ChatChoice, attachmentIds: [String] = [], via client: RpcClient) async throws -> NewChatResult {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let create = NewChatCall.createThread(projectId: projectId, title: title(from: body), choice: choice)
        guard let threadId = try await client.call(create.tag, create.payload)?["id"]?.stringValue else { throw RpcFailure.badResponse("no thread id") }
        let send = NewChatCall.send(threadId: threadId, text: body, attachmentIds: attachmentIds)
        do {
            let sent = try await client.call(send.tag, send.payload)
            return NewChatResult(threadId: threadId, turnId: sent?["turnId"]?.stringValue, sendError: nil)
        } catch {
            // Once the thread exists, every error is the first message's: rethrowing would keep the
            // sheet's draft, and a second Send would make a second, empty thread on the Mac.
            return NewChatResult(threadId: threadId, turnId: nil, sendError: sendFailure(error))
        }
    }

    /// Any error of the first `SendMessage` as an `RpcFailure` (a cancelled task reads as `disconnected`).
    static func sendFailure(_ error: Error) -> RpcFailure {
        if let f = error as? RpcFailure { return f }
        if error is CancellationError { return .disconnected }
        return .badResponse(error.localizedDescription)
    }

    /// `CreateCard` (Backlog or To do): made, never started; starting it stays a separate move.
    public static func createCard(_ draft: NewCardDraft, choice: ChatChoice, via client: RpcClient) async throws -> BoardCard {
        guard let projectId = draft.projectId else { throw RpcFailure.badResponse("no project") }
        let call = NewChatCall.createCard(projectId: projectId, column: draft.column, title: draft.title, description: draft.description, choice: choice)
        guard let v = try await client.call(call.tag, call.payload) else { throw RpcFailure.badResponse("no card") }
        return try v.decode(BoardCard.self)
    }

    /// The sheet's inline error (spec §12: offline host, no grant, account invalid, …).
    public static func words(_ error: Error, hostName: String) -> String {
        if let h = error as? HostError { return h.message }
        if let w = error as? WakeFailure { return w.message }
        guard let f = error as? RpcFailure else { return error.localizedDescription }
        switch f {
        case .disconnected:
            return "\(hostName) is offline. Your draft is kept."
        case let .fail(tag, value):
            let reason = value["reason"]?.stringValue ?? ""
            switch tag {
            case "AccessRemoved", "NotFound":
                return "You don't have access to this project on \(hostName)."
            case "AccountNotFound":
                return "That account is gone from \(hostName). Pick another."
            case "AccountInvalid":
                switch reason {
                case "removed": return "That account was removed on \(hostName). Pick another."
                case "in-use": return "That account can't be used for this."
                default: return "That account can't be used (\(reason.isEmpty ? "invalid" : reason))."
                }
            case "WorktreeError":
                switch reason {
                case "unsafe-repo": return "This project's .git is not a folder"
                case "not-git": return "Not a git repository"
                case "no-commits": return "The repository has no commits yet"
                default: return "Couldn't create the worktree"
                }
            case "InvalidTitle":
                return "The title is empty or too long."
            case "CardInvalid":
                switch reason {
                case "title": return "The title must be 1 to \(cardTitleMax) characters."
                case "description-too-large": return "The description is too long."
                case "too-many-cards": return "The board is full."
                default: return "The Mac refused the card (\(reason))."
                }
            case "AttachmentRejected":
                return AttachmentRejection(f)?.words ?? "Upload failed"
            default:
                return f.message
            }
        default:
            return f.message
        }
    }
}

// MARK: attachments

/// Uploads a picked photo (`BeginAttachment`, `AppendAttachmentChunk` in 256 KiB pieces,
/// `CommitAttachment`), as the Mac composer does; the id then goes with `SendMessage`.
public enum AttachmentUpload {
    /// Under `UPLOAD_CHUNK_BYTES` (512 KiB).
    public static let chunkBytes = 256 * 1024

    public static func beginPayload(name: String, mime: String, size: Int) -> JSONValue {
        .object(["name": .string(name), "mime": .string(mime), "size": .number(Double(size))])
    }

    /// `bytes` is `Schema.Uint8ArrayFromBase64`: standard base64, padded.
    public static func chunkPayload(attachmentId: String, offset: Int, bytes: Data) -> JSONValue {
        .object(["attachmentId": .string(attachmentId), "offset": .number(Double(offset)), "bytes": .string(bytes.base64EncodedString())])
    }

    /// Uploads bytes held in memory (a photo). A failure discards the half-made upload (best effort) and throws.
    public static func upload(_ data: Data, name: String, mime: String, via client: RpcClient) async throws -> CommittedAttachment {
        try await upload(size: data.count, name: name, mime: mime, via: client) { offset, count in
            data.subdata(in: offset ..< offset + count)
        }
    }

    /// Uploads a file on disk (any picked document), read one chunk at a time so a 100 MB file is
    /// never held in memory whole.
    public static func upload(file url: URL, name: String, mime: String, via client: RpcClient) async throws -> CommittedAttachment {
        let size = try (FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        return try await upload(size: size, name: name, mime: mime, via: client) { offset, count in
            try handle.seek(toOffset: UInt64(offset))
            let chunk = try handle.read(upToCount: count) ?? Data()
            guard chunk.count == count else { throw RpcFailure.badResponse("the file changed while uploading") }
            return chunk
        }
    }

    /// `BeginAttachment`, the chunks in order (`read(offset, count)`), `CommitAttachment`. A failure
    /// discards the half-made upload (best effort) and throws.
    public static func upload(size: Int, name: String, mime: String, via client: RpcClient, read: (Int, Int) throws -> Data) async throws -> CommittedAttachment {
        guard let id = try await client.call(RpcTag.beginAttachment, beginPayload(name: name, mime: mime, size: size))?["attachmentId"]?.stringValue else {
            throw RpcFailure.badResponse("no attachment id")
        }
        do {
            var offset = 0
            while offset < size {
                let count = min(chunkBytes, size - offset)
                _ = try await client.call(RpcTag.appendAttachmentChunk, chunkPayload(attachmentId: id, offset: offset, bytes: try read(offset, count)))
                offset += count
            }
            let ref = try await client.call(RpcTag.commitAttachment, .object(["attachmentId": .string(id)]))
            return CommittedAttachment(ref, fallbackId: id)
        } catch {
            _ = try? await client.call(RpcTag.discardAttachment, .object(["attachmentId": .string(id)]))
            throw error
        }
    }

    /// Removes a committed attachment that won't be sent (best effort; a sent or unknown id is a no-op).
    public static func discard(_ attachmentId: String, via client: RpcClient) async {
        _ = try? await client.call(RpcTag.discardAttachment, .object(["attachmentId": .string(attachmentId)]))
    }
}
