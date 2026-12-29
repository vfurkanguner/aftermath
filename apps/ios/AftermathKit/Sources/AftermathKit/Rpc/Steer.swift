import Foundation

// Steering a thread from the phone (iPhone spec §1, §7.3): send or queue a message, answer an
// approval, stop a turn or a subagent. Each call is a value with its RPC tag and payload, so the
// wire shape is tested without a host (`packages/contracts/src/rpc.ts` is the source of truth).

/// `ApprovalDecision`.
public enum ApprovalDecision: String, Equatable, Sendable, CaseIterable {
    case approve
    case approveAlways = "approve-always"
    case approveFolder = "approve-folder"
    case deny
}

/// The mode an approved plan goes on in (`PermissionMode`, minus `plan`).
public enum PlanMode: String, Equatable, Sendable {
    case auto
    case ask
}

/// An answer to one approval request.
public enum ApprovalAnswer: Equatable, Sendable {
    /// A tool call: approve, approve-always, approve-folder or deny.
    case decide(ApprovalDecision)
    /// `AskUserQuestion`: question text → answer (`approve` with `answers`).
    case answers([String: String])
    /// `ExitPlanMode` approved: go on in `mode`.
    case approvePlan(PlanMode)
    /// `ExitPlanMode` sent back with what to change (`deny` with `feedback`).
    case revisePlan(feedback: String)
    /// A question or plan skipped / refused without words.
    case skip
}

/// One steering RPC.
public enum SteerCall: Equatable, Sendable {
    case send(threadId: String, text: String, attachmentIds: [String] = [])
    case queue(threadId: String, text: String, attachmentIds: [String] = [])
    case removeQueued(threadId: String, id: String)
    case sendQueuedNow(threadId: String)
    case respond(threadId: String, requestId: String, ApprovalAnswer)
    case interrupt(threadId: String)
    case stopSubagent(threadId: String, runId: String)
    /// `SetPermissionMode`: the thread's mode, from its next tool decision.
    case setMode(threadId: String, mode: ChatMode)
    /// nil: the model's default.
    case setEffort(threadId: String, effort: String?)
    case pin(threadId: String, pinned: Bool)
    /// Pinned or not, and that part of the list as it now stands.
    case place(threadId: String, pinned: Bool, order: [String])
    case rename(threadId: String, title: String)
    case archive(threadId: String)
    /// `done`, `later` (until something changes in the thread), or nil to clear the mark.
    case mark(threadId: String, state: String?)
    case undoTurn(threadId: String, turnId: String)
    case stopJob(threadId: String, jobId: String)
    /// The agent and model from the next turn on; another agent takes the thread over with a summary.
    case setAgent(threadId: String, agent: String, model: String)
    /// `text` in the place of the message that began `turnId`: that turn and those after it go.
    case edit(threadId: String, turnId: String, text: String)

    public var tag: String {
        switch self {
        case .send: return RpcTag.sendMessage
        case .queue: return RpcTag.queueMessage
        case .removeQueued: return RpcTag.removeQueuedMessage
        case .sendQueuedNow: return RpcTag.sendQueuedNow
        case .respond: return RpcTag.respondToApproval
        case .interrupt: return RpcTag.interruptTurn
        case .stopSubagent: return RpcTag.stopSubagent
        case .setMode: return RpcTag.setPermissionMode
        case .setEffort: return RpcTag.setThreadEffort
        case .pin: return RpcTag.setThreadPinned
        case .place: return RpcTag.placeThread
        case .rename: return RpcTag.renameThread
        case .archive: return RpcTag.setThreadArchived
        case .mark: return RpcTag.setThreadTriage
        case .undoTurn: return RpcTag.undoTurn
        case .stopJob: return RpcTag.stopBackgroundJob
        case .setAgent: return RpcTag.setThreadAgent
        case .edit: return RpcTag.editMessage
        }
    }

    public var payload: JSONValue {
        switch self {
        case let .send(threadId, text, ids), let .queue(threadId, text, ids):
            var o: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
            if !ids.isEmpty { o["attachmentIds"] = .array(ids.map { .string($0) }) }
            return .object(o)
        case let .stopJob(threadId, jobId):
            return .object(["threadId": .string(threadId), "jobId": .string(jobId)])
        case let .setAgent(threadId, agent, model):
            return .object(["threadId": .string(threadId), "agent": .string(agent), "model": .string(model)])
        case let .edit(threadId, turnId, text):
            return .object(["threadId": .string(threadId), "turnId": .string(turnId), "text": .string(text)])
        case let .removeQueued(threadId, id):
            return .object(["threadId": .string(threadId), "id": .string(id)])
        case let .sendQueuedNow(threadId), let .interrupt(threadId):
            return .object(["threadId": .string(threadId)])
        case let .stopSubagent(threadId, runId):
            return .object(["threadId": .string(threadId), "runId": .string(runId)])
        case let .setMode(threadId, mode):
            return .object(["threadId": .string(threadId), "mode": .string(mode.rawValue)])
        case let .setEffort(threadId, effort):
            return .object(["threadId": .string(threadId), "effort": effort.map { .string($0) } ?? .null])
        case let .pin(threadId, pinned):
            return .object(["threadId": .string(threadId), "pinned": .bool(pinned)])
        case let .place(threadId, pinned, order):
            return .object(["threadId": .string(threadId), "pinned": .bool(pinned), "order": .array(order.map { .string($0) })])
        case let .rename(threadId, title):
            return .object(["threadId": .string(threadId), "title": .string(title)])
        case let .archive(threadId):
            return .object(["threadId": .string(threadId), "archived": .bool(true)])
        case let .mark(threadId, state):
            return .object(["threadId": .string(threadId), "mark": state.map { .object(["state": .string($0)]) } ?? .null])
        case let .undoTurn(threadId, turnId):
            return .object(["threadId": .string(threadId), "turnId": .string(turnId)])
        case let .respond(threadId, requestId, answer):
            var o: [String: JSONValue] = ["threadId": .string(threadId), "requestId": .string(requestId)]
            switch answer {
            case let .decide(d):
                o["decision"] = .string(d.rawValue)
            case let .answers(answers):
                o["decision"] = .string(ApprovalDecision.approve.rawValue)
                o["answers"] = .object(answers.mapValues { .string($0) })
            case let .approvePlan(mode):
                o["decision"] = .string(ApprovalDecision.approve.rawValue)
                o["mode"] = .string(mode.rawValue)
            case let .revisePlan(feedback):
                o["decision"] = .string(ApprovalDecision.deny.rawValue)
                let trimmed = feedback.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { o["feedback"] = .string(trimmed) }
            case .skip:
                o["decision"] = .string(ApprovalDecision.deny.rawValue)
            }
            return .object(o)
        }
    }
}

public extension RpcClient {
    /// Runs one steering call; its success value (`nil` for a void one).
    @discardableResult
    func perform(_ call: SteerCall) async throws -> JSONValue? {
        try await self.call(call.tag, call.payload)
    }
}

/// Why something a person did failed, in words.
public enum SteerWords {
    public static func of(_ error: Error) -> String {
        if let f = error as? RpcFailure { return f == .disconnected ? "Not connected to the Mac." : f.message }
        if let h = error as? HostError { return h.message }
        if let w = error as? WakeFailure { return w.message }
        return error.localizedDescription
    }
}

// MARK: composer

/// What the composer's Send did.
public enum SendOutcome: Equatable, Sendable {
    /// Sent now: a turn started (`SendMessage`'s `turnId`).
    case sent(turnId: String)
    /// Waiting in the thread's queue (`QueueMessage`'s `id`): shown as queued until it is sent.
    case queued(id: String)
}

public enum Composer {
    /// Whether Send queues: while a turn runs, while one waits for an approval, and while earlier
    /// messages already wait (a new one never jumps the queue). As the web's composer.
    public static func queues(status: ThreadStatus?, turnRunning: Bool, queued: Int) -> Bool {
        turnRunning || queued > 0 || status == .running || status == .awaitingApproval
    }

    /// Sends or queues `text`. A `SendMessage` refused with `ThreadBusy` (a turn started between
    /// our look and the send: a card run, the Mac) is queued instead of failing.
    public static func send(_ text: String, threadId: String, attachmentIds: [String] = [], queue: Bool, via client: RpcClient) async throws -> SendOutcome {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !queue {
            do {
                let v = try await client.perform(.send(threadId: threadId, text: text, attachmentIds: attachmentIds))
                return .sent(turnId: v?["turnId"]?.stringValue ?? "")
            } catch let RpcFailure.fail(tag, _) where tag == "ThreadBusy" {
                // Falls through to the queue.
            }
        }
        let v = try await client.perform(.queue(threadId: threadId, text: text, attachmentIds: attachmentIds))
        return .queued(id: v?["id"]?.stringValue ?? "")
    }
}

// MARK: approvals

public extension ApprovalPart {
    var isQuestion: Bool { toolName == "AskUserQuestion" }
    var isPlan: Bool { toolName == "ExitPlanMode" }

    /// A plain tool approval's buttons, in display order (as the web's card): Deny, then "Allow
    /// folder" when the host offers to remember a folder, "Always" when it offers to remember the
    /// tool (never on an outside-cwd ask), then Approve.
    var offeredDecisions: [ApprovalDecision] {
        var out: [ApprovalDecision] = [.deny]
        if allowAlways == .folder, folder != nil { out.append(.approveFolder) }
        if allowAlways == .yes, reason != "outside-cwd" { out.append(.approveAlways) }
        out.append(.approve)
        return out
    }

    /// The plan an `ExitPlanMode` call hands over; empty when it is in the agent's message instead.
    var planText: String {
        (input["plan"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public extension TurnView {
    /// Whether an approval can still be answered: unanswered, and its turn still runs (an MCP
    /// app's ask stays answerable after its turn ended).
    func isAnswerable(_ approval: ApprovalPart) -> Bool {
        approval.decision == nil && (state == .running || approval.app)
    }
}

// MARK: questions (`AskUserQuestion`)

public struct QuestionOption: Equatable, Sendable {
    public let label: String
    public let description: String
}

public struct Question: Equatable, Sendable {
    public let question: String
    public let header: String
    public let multiSelect: Bool
    public let options: [QuestionOption]
}

/// One question's choice: the labels picked, and the "Other" text when that is picked.
public struct QuestionChoice: Equatable, Sendable {
    public var picked: [String] = []
    public var other = false
    public var otherText = ""

    public init(picked: [String] = [], other: Bool = false, otherText: String = "") {
        self.picked = picked
        self.other = other
        self.otherText = otherText
    }
}

public enum Questions {
    /// The label of the free-text choice.
    public static let otherLabel = "Other"

    /// The questions of an `AskUserQuestion` input, read defensively (as the web's `parseQuestions`):
    /// anything malformed is dropped.
    public static func parse(_ input: JSONValue) -> [Question] {
        guard case let .array(raw)? = input["questions"] else { return [] }
        func str(_ v: JSONValue?) -> String? {
            guard let s = v?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
            return s
        }
        return raw.compactMap { q in
            guard let question = str(q["question"]) else { return nil }
            var options: [QuestionOption] = []
            if case let .array(opts)? = q["options"] {
                for o in opts {
                    guard let label = str(o["label"]) else { continue }
                    options.append(QuestionOption(label: label, description: str(o["description"]) ?? ""))
                }
            }
            return Question(question: question, header: str(q["header"]) ?? "", multiSelect: q["multiSelect"]?.boolValue == true, options: options)
        }
    }

    /// The choice after tapping `label` (nil: "Other").
    public static func toggle(_ q: Question, _ c: QuestionChoice, _ label: String?) -> QuestionChoice {
        var c = c
        if !q.multiSelect {
            if let label { c.picked = [label]; c.other = false } else { c.picked = []; c.other = true }
            return c
        }
        guard let label else { c.other.toggle(); return c }
        if let i = c.picked.firstIndex(of: label) { c.picked.remove(at: i) } else { c.picked.append(label) }
        return c
    }

    /// The answer a choice gives: picked labels in Claude's order, then the owner's words, joined by
    /// ", "; nil while there is none (nothing picked, or "Other" left empty).
    public static func answer(_ q: Question, _ c: QuestionChoice) -> String? {
        let labels = q.options.map(\.label).filter { c.picked.contains($0) }
        let other = c.other ? c.otherText.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        if c.other, other.isEmpty { return nil }
        let parts = other.isEmpty ? labels : labels + [other]
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// Every question's answer keyed by its text, or nil while one is missing (or there are none).
    public static func answers(_ questions: [Question], _ choices: [QuestionChoice]) -> [String: String]? {
        guard !questions.isEmpty else { return nil }
        var out: [String: String] = [:]
        for (i, q) in questions.enumerated() {
            guard let a = answer(q, i < choices.count ? choices[i] : QuestionChoice()) else { return nil }
            out[q.question] = a
        }
        return out
    }
}
