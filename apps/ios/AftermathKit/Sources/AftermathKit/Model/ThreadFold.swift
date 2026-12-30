import Foundation

// A port of the web's fold (`apps/web/src/data/thread-view.ts` `foldEvents`) and of its turn
// segmenting (`apps/web/src/chat/turn-chrome.tsx` `segmentParts`), iPhone spec §7.4. Same item
// kinds, same rules. Swift's value types give the web's copy-on-change for free.

public enum TurnState: String, Codable, Equatable, Sendable {
    case running, completed, failed, interrupted
}

/// The view an MCP app draws for a call.
public struct ToolApp: Codable, Equatable, Sendable {
    public var server: String
    public var resourceUri: String
}

public struct ToolPart: Codable, Equatable, Sendable {
    public var toolCallId: String
    public var name: String
    public var input: JSONValue
    /// nil while the call runs.
    public var output: String?
    public var isError: Bool
    /// The subagent call this belongs to (`parentToolCallId`).
    public var parent: String?
    /// MCP Apps: the call has a view.
    public var app: ToolApp?
    /// When it was called, and when it answered.
    public var startedAt: Date?
    public var endedAt: Date?
}

public struct ApprovalPart: Codable, Equatable, Sendable {
    public var requestId: String
    public var toolName: String
    public var input: JSONValue
    public var reason: String
    public var path: String?
    public var allowAlways: AllowAlways
    public var folder: String?
    /// nil while unanswered.
    public var decision: String?
    public var decidedBy: Actor?
    public var answers: [String: String]?
    public var planMode: String?
    public var feedback: String?
    public var app: Bool
}

public enum PartView: Codable, Equatable, Sendable {
    case text(partId: String, text: String, parent: String?)
    case reasoning(partId: String, text: String, parent: String?)
    case tool(ToolPart)
    case approval(ApprovalPart)
    case notice(seq: Int, text: String)

    /// The subagent call a part belongs to, if any.
    public var parent: String? {
        switch self {
        case let .text(_, _, p), let .reasoning(_, _, p): return p
        case let .tool(t): return t.parent
        case .approval, .notice: return nil
        }
    }

    public var tool: ToolPart? {
        if case let .tool(t) = self { return t }
        return nil
    }
}

public struct TurnUsage: Codable, Equatable, Sendable {
    public var inputTokens: Int
    public var outputTokens: Int
    public var cacheReadTokens: Int?
    public var cacheCreationTokens: Int?
    public var costUsd: Double?
    public var costPartial: Bool
    public var durationMs: Int?
    public var models: [String]

    init(_ body: UsageBody) {
        let detailed = body.cacheReadTokens != nil
        let names = body.models?.map(\.model) ?? (body.model.map { [$0] } ?? [])
        inputTokens = body.inputTokens
        outputTokens = body.outputTokens
        cacheReadTokens = detailed ? body.cacheReadTokens : nil
        cacheCreationTokens = detailed ? (body.cacheCreationTokens ?? 0) : nil
        costUsd = detailed ? body.costUsd : nil
        costPartial = !detailed || body.costUsd == nil
        durationMs = body.durationMs
        models = unique(names)
    }

    /// A retry adds to the turn's usage, never replaces it.
    func adding(_ body: UsageBody) -> TurnUsage {
        let next = TurnUsage(body)
        var out = self
        let bothDetailed = cacheReadTokens != nil && next.cacheReadTokens != nil
        out.inputTokens += next.inputTokens
        out.outputTokens += next.outputTokens
        out.cacheReadTokens = bothDetailed ? cacheReadTokens! + next.cacheReadTokens! : nil
        out.cacheCreationTokens = bothDetailed ? (cacheCreationTokens ?? 0) + (next.cacheCreationTokens ?? 0) : nil
        out.costUsd = addNullable(costUsd, next.costUsd)
        out.costPartial = costPartial || next.costPartial
        out.durationMs = addNullable(durationMs, next.durationMs)
        out.models = unique(models + next.models)
        return out
    }
}

func addNullable<T: AdditiveArithmetic>(_ a: T?, _ b: T?) -> T? {
    guard let a else { return b }
    guard let b else { return a }
    return a + b
}

func unique(_ items: [String]) -> [String] {
    var seen = Set<String>()
    return items.filter { seen.insert($0).inserted }
}

/// A `peer-asked` note; `seq` names it.
public struct PeerAskedNote: Codable, Equatable, Sendable, Identifiable {
    public let seq: Int
    public let asked: PeerAsked
    public var id: Int { seq }
}

public struct TurnView: Codable, Equatable, Sendable, Identifiable {
    public var turnId: String
    public var userText = ""
    public var userActor: Actor?
    public var userAttachments: [AttachmentRef] = []
    public var state: TurnState = .running
    public var error: String?
    public var failureReason: String?
    public var failureAccountId: String?
    public var interruptedBy: String?
    public var interruptActor: Actor?
    public var parts: [PartView] = []
    public var usage: TurnUsage?
    /// AFT-530: the agent's suggested next message once the turn ended (nil: none).
    public var suggestion: String?
    public var startedAt: Date?
    public var endedAt: Date?
    /// The files it changed; nil when none (or an older Mac).
    public var changes: TurnChanges?
    /// They were put back.
    public var undone = false
    /// Other chats' questions about this one, answered while this turn was its last; nil when none
    /// (optional, so a copy saved before it still reads).
    public var asked: [PeerAskedNote]?
    /// What set a bot off, when nobody wrote.
    public var cause: BotCause?

    public var id: String { turnId }

    public init(turnId: String) { self.turnId = turnId }
}

public struct ThreadView: Codable, Equatable, Sendable {
    public var lastSeq = 0
    public var turns: [TurnView] = []
    public var sessionId: String?
    /// Turns edited away: an event that still comes for one is not a new turn.
    var rewound: Set<String> = []

    public init() {}

    /// Folds a batch of events. Idempotent: an event with `seq <= lastSeq` is a replay and is
    /// skipped. An event of a type this build doesn't know still moves `lastSeq` (so a resume
    /// never asks for it again) but changes nothing else.
    public mutating func fold(_ events: [ThreadEvent]) {
        for e in events { fold(e) }
    }

    public mutating func fold(_ e: ThreadEvent) {
        guard e.seq > lastSeq else { return }
        lastSeq = e.seq
        switch e.body {
        case let .session(id):
            sessionId = id
            return
        case .unknown:
            return
        default:
            break
        }
        guard !rewound.contains(e.turnId) else { return }
        let t = turnIndex(e.turnId)
        switch e.body {
        case let .userMessage(text, attachments, cause):
            turns[t].userText = text
            turns[t].userActor = e.actor
            turns[t].userAttachments = attachments
            turns[t].cause = cause
            if turns[t].startedAt == nil { turns[t].startedAt = e.at.flatMap(ThreadList.date) }
        case .turnStarted:
            turns[t].startedAt = e.at.flatMap(ThreadList.date) ?? turns[t].startedAt
        case let .turnChanges(changes):
            turns[t].changes = changes
        case .turnUndone:
            turns[t].undone = true
        case .session, .unknown:
            break
        case let .textDelta(partId, text, parent):
            appendText(t, reasoning: false, partId: partId, text: text, parent: parent)
        case let .reasoningDelta(partId, text, parent):
            appendText(t, reasoning: true, partId: partId, text: text, parent: parent)
        case let .toolCall(id, name, input, parent):
            turns[t].parts.append(.tool(ToolPart(toolCallId: id, name: name, input: input, output: nil, isError: false, parent: parent, app: nil, startedAt: e.at.flatMap(ThreadList.date))))
        case let .toolResult(id, output, isError):
            changeTools(t, id) { $0.output = output; $0.isError = isError; $0.endedAt = e.at.flatMap(ThreadList.date) }
        case let .approvalRequest(requestId, _, toolName, input, reason, path, allowAlways, folder, app):
            turns[t].parts.append(.approval(ApprovalPart(requestId: requestId, toolName: toolName, input: input, reason: reason, path: path, allowAlways: allowAlways, folder: folder, decision: nil, decidedBy: nil, answers: nil, planMode: nil, feedback: nil, app: app)))
        case let .approvalResolved(requestId, decision, answers, mode, feedback):
            for i in turns[t].parts.indices {
                guard case var .approval(a) = turns[t].parts[i], a.requestId == requestId else { continue }
                a.decision = decision
                a.decidedBy = e.actor
                a.answers = answers
                a.planMode = mode
                a.feedback = feedback
                turns[t].parts[i] = .approval(a)
            }
        case let .usage(body):
            turns[t].usage = turns[t].usage?.adding(body) ?? TurnUsage(body)
        case .turnCompleted:
            turns[t].state = .completed
            turns[t].endedAt = e.at.flatMap(ThreadList.date)
        case let .turnFailed(message, reason, accountId):
            turns[t].state = .failed
            turns[t].endedAt = e.at.flatMap(ThreadList.date)
            turns[t].error = message
            turns[t].failureReason = reason
            turns[t].failureAccountId = accountId
        case let .turnInterrupted(reason):
            turns[t].state = .interrupted
            turns[t].endedAt = e.at.flatMap(ThreadList.date)
            turns[t].interruptedBy = reason
            turns[t].interruptActor = e.actor
        case let .notice(text):
            turns[t].parts.append(.notice(seq: e.seq, text: text))
        case let .mcpApp(id, server, uri):
            changeTools(t, id) { $0.app = ToolApp(server: server, resourceUri: uri) }
        case let .suggestion(text):
            turns[t].suggestion = text
        case let .peerAsked(asked):
            turns[t].asked = (turns[t].asked ?? []) + [PeerAskedNote(seq: e.seq, asked: asked)]
        case let .turnsRewound(from):
            // The turns from there up to this one were edited away.
            if let i = turns.firstIndex(where: { $0.turnId == from }), i < t {
                rewound.formUnion(turns[i ..< t].map(\.turnId))
                turns.removeSubrange(i ..< t)
            }
        }
    }

    /// The event's turn (searched from the end, where a stream writes); made when new.
    mutating func turnIndex(_ turnId: String) -> Int {
        if let i = turns.lastIndex(where: { $0.turnId == turnId }) { return i }
        turns.append(TurnView(turnId: turnId))
        return turns.count - 1
    }

    mutating func appendText(_ t: Int, reasoning: Bool, partId: String, text: String, parent: String?) {
        let i = turns[t].parts.lastIndex { part in
            switch part {
            case let .text(id, _, _): return !reasoning && id == partId
            case let .reasoning(id, _, _): return reasoning && id == partId
            default: return false
            }
        }
        guard let i else {
            turns[t].parts.append(reasoning ? .reasoning(partId: partId, text: text, parent: parent) : .text(partId: partId, text: text, parent: parent))
            return
        }
        // Move the enum out before appending so Swift CoW keeps the String buffer uniquely
        // referenced (amortized O(1) append instead of O(N^2) full-string copies per streamed token).
        let existing = turns[t].parts[i]
        turns[t].parts[i] = .notice(seq: 0, text: "")
        switch existing {
        case .text(let id, var old, let p):
            old.append(text)
            turns[t].parts[i] = .text(partId: id, text: old, parent: p)
        case .reasoning(let id, var old, let p):
            old.append(text)
            turns[t].parts[i] = .reasoning(partId: id, text: old, parent: p)
        default:
            turns[t].parts[i] = existing
        }
    }

    mutating func changeTools(_ t: Int, _ toolCallId: String, _ change: (inout ToolPart) -> Void) {
        for i in turns[t].parts.indices {
            guard case var .tool(tool) = turns[t].parts[i], tool.toolCallId == toolCallId else { continue }
            change(&tool)
            turns[t].parts[i] = .tool(tool)
        }
    }
}

// MARK: suggested next message (AFT-530, AFT-539)

public extension ThreadView {
    /// The suggested next message the composer offers, or nil (a port of the web's
    /// `composerSuggestion`): only when the owner wants them (Settings › Chat), no turn runs, and the
    /// last turn completed with a suggestion and waits on nothing: an approval still open anywhere
    /// keeps its own card. An empty chat has no turn, so none.
    func composerSuggestion(enabled: Bool, running: Bool) -> String? {
        guard enabled, !running, let last = turns.last, last.state == .completed, let text = last.suggestion else { return nil }
        for turn in turns {
            for case let .approval(a) in turn.parts where a.decision == nil { return nil }
        }
        return text
    }
}

// MARK: segments (how a turn is drawn)

/// Claude Code's subagent tools: `Agent` (formerly `Task`).
public let subagentToolNames: Set<String> = ["Agent", "Task"]

public extension PartView {
    var isSubagentCall: Bool { tool.map { subagentToolNames.contains($0.name) } ?? false }
    /// A shell command: consecutive ones fold into one group.
    var isShell: Bool { tool?.name == "Bash" }
}

public indirect enum PartSegment: Equatable, Sendable {
    case part(PartView, index: Int)
    case commands([ToolPart], firstIndex: Int)
    /// A subagent call with its own parts under it; `steps`: its direct tool calls.
    case subagent(ToolPart, index: Int, children: [PartSegment], steps: Int)

    public var id: Int {
        switch self {
        case let .part(_, i), let .commands(_, i), let .subagent(_, i, _, _): return i
        }
    }
}

/// A turn's parts as drawn, one level at a time: a subagent's parts go under the call that
/// started it (only when that call comes earlier in the turn), recursively; a loop is drawn flat;
/// on each level a run of two or more shell commands folds into one `commands` segment.
public func segmentParts(_ parts: [PartView]) -> [PartSegment] {
    var subagentCalls = Set<String>()
    var byParent: [String: [Int]] = [:]
    let top = "\u{0}top"
    for (index, part) in parts.enumerated() {
        let key = part.parent.flatMap { subagentCalls.contains($0) ? $0 : nil } ?? top
        if part.isSubagentCall, let t = part.tool { subagentCalls.insert(t.toolCallId) }
        byParent[key, default: []].append(index)
    }
    func level(_ parent: String, _ seen: Set<String>) -> [PartSegment] {
        let indices = byParent[parent] ?? []
        var out: [PartSegment] = []
        var k = 0
        while k < indices.count {
            let i = indices[k]
            let part = parts[i]
            if part.isShell {
                var run: [ToolPart] = []
                var j = k
                while j < indices.count, parts[indices[j]].isShell, let t = parts[indices[j]].tool {
                    run.append(t)
                    j += 1
                }
                if run.count >= 2 {
                    out.append(.commands(run, firstIndex: i))
                    k = j
                    continue
                }
            }
            if part.isSubagentCall, let call = part.tool, !seen.contains(call.toolCallId) {
                let children = level(call.toolCallId, seen.union([call.toolCallId]))
                let steps = (byParent[call.toolCallId] ?? []).filter { parts[$0].tool != nil }.count
                out.append(.subagent(call, index: i, children: children, steps: steps))
            } else {
                out.append(.part(part, index: i))
            }
            k += 1
        }
        return out
    }
    return level(top, [])
}

public extension TurnView {
    /// Unanswered approvals of a running turn.
    var pendingApprovals: [ApprovalPart] {
        guard state == .running else { return [] }
        return parts.compactMap { if case let .approval(a) = $0, a.decision == nil { return a } else { return nil } }
    }

    /// The running turn's status line, from its last part (as the web's).
    var activity: String? {
        guard state == .running else { return nil }
        let pending = pendingApprovals
        if !pending.isEmpty {
            if pending.allSatisfy({ $0.toolName == "AskUserQuestion" }) { return "Waiting for your answer" }
            if pending.allSatisfy({ $0.toolName == "ExitPlanMode" }) { return "Waiting for your plan review" }
            return "Waiting for approval"
        }
        switch parts.last {
        case .text?: return "Writing…"
        case let .tool(t)? where t.output == nil: return "Running a tool…"
        default: return "Thinking…"
        }
    }

    /// The agent's own prose (not a subagent's), trimmed and joined.
    var assistantText: String {
        parts.compactMap { part -> String? in
            guard case let .text(_, text, nil) = part else { return nil }
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }.joined(separator: "\n\n")
    }
}

// MARK: how a turn reads (iPhone redesign)

/// One thing the agent did, as one line: a tool call, a subagent with its own steps, a thought.
public struct TurnStep: Equatable, Sendable, Identifiable {
    public enum Kind: Equatable, Sendable {
        case tool(ToolPart)
        case subagent(ToolPart, [TurnStep])
        case thought(String)
        /// Words the agent wrote on the way, and an approval already answered.
        case text(String)
        case approval(ApprovalPart)
    }

    public let id: Int
    public let kind: Kind

    public var tool: ToolPart? {
        switch kind {
        case let .tool(t), let .subagent(t, _): return t
        default: return nil
        }
    }
}

/// A turn in reading order: the words, and between them the work, folded into one line.
public enum TurnBlock: Equatable, Sendable, Identifiable {
    case text(id: Int, String)
    case steps(id: Int, [TurnStep])
    case approval(id: Int, ApprovalPart)
    case notice(id: Int, String)

    public var id: Int {
        switch self {
        case let .text(id, _), let .steps(id, _), let .approval(id, _), let .notice(id, _): return id
        }
    }
}

public extension TurnView {
    /// Whether an approval still waits for an answer here.
    private func waits(_ a: ApprovalPart) -> Bool { a.decision == nil && (state == .running || a.app) }

    /// The turn as it is drawn. While it runs, all its work is one line under its words. Once it ended,
    /// that line ("Worked for 1m 12s") is over the last of them.
    var blocks: [TurnBlock] {
        var out: [TurnBlock] = []
        var live: [TurnStep] = []
        func add(_ step: TurnStep) {
            if state == .running { live.append(step) } else if case let .steps(id, steps)? = out.last { out[out.count - 1] = .steps(id: id, steps + [step]) } else { out.append(.steps(id: step.id, [step])) }
        }
        for segment in segmentParts(parts) {
            switch segment {
            case let .commands(tools, first):
                for (i, t) in tools.enumerated() { add(TurnStep(id: first + i, kind: .tool(t))) }
            case .subagent:
                if let step = Self.step(segment) { add(step) }
            case let .part(part, index):
                switch part {
                case let .tool(t) where t.isShownElsewhere: break
                case let .text(_, text, _):
                    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append(.text(id: index, text)) }
                case let .approval(a) where waits(a): out.append(.approval(id: index, a))
                case let .notice(_, text): out.append(.notice(id: index, text))
                default: if let step = Self.step(segment) { add(step) }
                }
            }
        }
        guard state != .running else { return out + [.steps(id: -2, live)] }
        let hasWork = out.contains { if case .steps = $0 { true } else { false } }
        guard hasWork, let last = out.lastIndex(where: { if case .text = $0 { true } else { false } }) else { return out }
        // The answer: the last words, with those right before them.
        var first = last
        while first > 0, case .text = out[first - 1] { first -= 1 }
        var steps: [TurnStep] = []
        var kept: [TurnBlock] = []
        for (i, block) in out.enumerated() {
            switch block {
            case let .steps(_, s): steps += s
            case let .text(id, text): if i < first { steps.append(TurnStep(id: id, kind: .text(text))) } else { kept.append(block) }
            case .approval, .notice: kept.append(block)
            }
        }
        // Notices from before the work stay first.
        return [.steps(id: -1, steps)] + kept
    }

    /// The block whose words are still being written.
    var writing: Int? {
        guard state == .running, case let .part(.text(_, _, _), index)? = segmentParts(parts).last else { return nil }
        return index
    }

    private static func step(_ segment: PartSegment) -> TurnStep? {
        switch segment {
        case .commands: return nil
        case let .subagent(call, index, children, _):
            var steps: [TurnStep] = []
            for child in children {
                if case let .commands(tools, first) = child {
                    for (i, t) in tools.enumerated() { steps.append(TurnStep(id: first + i, kind: .tool(t))) }
                } else if let s = step(child) { steps.append(s) }
            }
            return TurnStep(id: index, kind: .subagent(call, steps))
        case let .part(part, index):
            switch part {
            case let .text(_, text, _): return TurnStep(id: index, kind: .text(text))
            case let .reasoning(_, text, _): return TurnStep(id: index, kind: .thought(text))
            case let .tool(t): return TurnStep(id: index, kind: .tool(t))
            case let .approval(a): return TurnStep(id: index, kind: .approval(a))
            case let .notice(_, text): return TurnStep(id: index, kind: .text(text))
            }
        }
    }

    /// How long it worked, in seconds; nil when the Mac didn't say.
    var worked: TimeInterval? {
        if let ms = usage?.durationMs, state != .running { return Double(ms) / 1000 }
        guard let startedAt, let endedAt else { return nil }
        return endedAt.timeIntervalSince(startedAt)
    }
}

/// "8s", "1m 12s", "1h 4m".
public func shortDuration(_ seconds: TimeInterval) -> String {
    let s = max(0, Int(seconds.rounded()))
    if s < 60 { return "\(s)s" }
    if s < 3600 { return s % 60 == 0 ? "\(s / 60)m" : "\(s / 60)m \(s % 60)s" }
    return s % 3600 < 60 ? "\(s / 3600)h" : "\(s / 3600)h \(s % 3600 / 60)m"
}
