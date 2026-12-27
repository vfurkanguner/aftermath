import Foundation

// The board as the phone reads it (iPhone spec §7.3: a column picker, cards, attention flags as
// badges; tap opens the card's thread). Mirrors `Board` / `BoardCard` in
// `packages/contracts/src/board.ts`, tolerant as every mirror here (spec §3): an unknown column or
// badge keeps the card, read neutrally; a card that doesn't decode is dropped, not the board.

/// `BOARD_DISPLAY_COLUMNS` with `BOARD_COLUMN_LABELS`: `review` and `test` unify into `Verify`.
public enum BoardColumn: CaseIterable, Equatable, Hashable, Sendable, Identifiable, RawRepresentable {
    case backlog
    case todo
    case inProgress
    case verify
    case merge
    case done

    public init?(rawValue: String) {
        switch rawValue {
        case "backlog": self = .backlog
        case "todo": self = .todo
        case "in_progress": self = .inProgress
        case "review", "test": self = .verify
        case "merge": self = .merge
        case "done": self = .done
        default: return nil
        }
    }

    public var rawValue: String {
        switch self {
        case .backlog: return "backlog"
        case .todo: return "todo"
        case .inProgress: return "in_progress"
        case .verify: return "review"
        case .merge: return "merge"
        case .done: return "done"
        }
    }

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .backlog: return "Backlog"
        case .todo: return "To do"
        case .inProgress: return "In progress"
        case .verify: return "Verify"
        case .merge: return "Merge"
        case .done: return "Done"
        }
    }

    /// Whether a card's wire stage belongs to this column (`review` and `test` both live in `Verify`).
    public func matches(wire: String) -> Bool {
        switch self {
        case .verify: return wire == "review" || wire == "test"
        default: return wire == rawValue
        }
    }
}

/// How a badge reads: live work, the owner is needed, or something failed (the web's lamp).
public enum BadgeTone: Equatable, Sendable {
    case live
    case needsYou
    case failed
}

/// `CardBadge`, with the board's words (`apps/web/src/board/badge-view.ts`).
public enum CardBadge: Equatable, Sendable {
    case starting
    case queued
    case running
    case needsApproval
    case interrupted
    case failed
    case testsFailed
    case testError
    case reviewing
    case reviewError
    case roundsExhausted
    case ruleFile
    case secretFound
    case harnessError
    /// A badge this build doesn't know: shown with its raw words, neutral.
    case other(String)

    public init(raw: String) {
        switch raw {
        case "starting": self = .starting
        case "queued": self = .queued
        case "running": self = .running
        case "needs-approval": self = .needsApproval
        case "interrupted": self = .interrupted
        case "failed": self = .failed
        case "tests-failed": self = .testsFailed
        case "test-error": self = .testError
        case "reviewing": self = .reviewing
        case "review-error": self = .reviewError
        case "rounds-exhausted": self = .roundsExhausted
        case "rule-file": self = .ruleFile
        case "secret-found": self = .secretFound
        case "harness-error": self = .harnessError
        default: self = .other(raw)
        }
    }

    public var tone: BadgeTone {
        switch self {
        case .starting, .queued, .running, .reviewing, .other: return .live
        case .needsApproval, .interrupted, .roundsExhausted, .ruleFile, .harnessError: return .needsYou
        case .failed, .testsFailed, .testError, .reviewError, .secretFound: return .failed
        }
    }

    /// An attention flag: the card waits for the owner (a failure or a "needs you").
    public var isAttention: Bool { tone != .live }
}

public struct BoardCard: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let projectId: String
    /// Card keys: the card's human key ("AFT-12"); nil from an older server.
    public let key: String?
    /// The raw column; `columnKind` is nil for one this build doesn't know.
    public let column: String
    public let rank: String
    public let title: String
    public let threadId: String?
    public let badge: CardBadge?
    public let queuePosition: Int?
    /// `setup`, `review`, `agent`, `test`… of the live run; nil when none.
    public let liveKind: String?
    public let createdBy: String?
    /// Cloud 4b: the paired account that made the card over a remote link ("by {name}"); nil for
    /// the host owner's own window, an agent's or a scheduled task's card.
    public let createdByAccount: Actor?
    public let updatedAt: String
    /// Goals 2: `goal` for a goal (its column is derived from its cards); nil for an ordinary card.
    public let kind: String?
    /// Goals 2: a child card's goal; nil for a card of no goal.
    public let parentId: String?
    /// Goals 2, on a goal only: its resolved cards (Done or archived) of all of them.
    public let progress: GoalProgress?

    public var columnKind: BoardColumn? { BoardColumn(rawValue: column) }

    /// Goals 2: a goal (shown in the board's header, never as a card in a column).
    public var isGoal: Bool { kind == "goal" }

    /// Archived: in Backlog with the `cancelled` badge (contracts `isArchived`).
    public var isArchived: Bool { column == BoardColumn.backlog.rawValue && badge == .other("cancelled") }

    enum CodingKeys: String, CodingKey { case id, projectId, key, column, rank, title, threadId, badge, queuePosition, liveKind, createdBy, createdByAccount, updatedAt, kind, parentId, progress }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = (try? c.decode(String.self, forKey: .projectId)) ?? ""
        key = try? c.decodeIfPresent(String.self, forKey: .key)
        column = try c.decode(String.self, forKey: .column)
        rank = (try? c.decode(String.self, forKey: .rank)) ?? ""
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        threadId = try? c.decodeIfPresent(String.self, forKey: .threadId)
        badge = (try? c.decodeIfPresent(String.self, forKey: .badge)).flatMap { $0.map(CardBadge.init(raw:)) }
        queuePosition = try? c.decodeIfPresent(Int.self, forKey: .queuePosition)
        liveKind = try? c.decodeIfPresent(String.self, forKey: .liveKind)
        createdBy = try? c.decodeIfPresent(String.self, forKey: .createdBy)
        createdByAccount = try? c.decodeIfPresent(Actor.self, forKey: .createdByAccount)
        updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
        kind = try? c.decodeIfPresent(String.self, forKey: .kind)
        parentId = try? c.decodeIfPresent(String.self, forKey: .parentId)
        progress = try? c.decodeIfPresent(GoalProgress.self, forKey: .progress)
    }

    public init(
        id: String,
        column: String,
        title: String,
        threadId: String? = nil,
        badge: CardBadge? = nil,
        queuePosition: Int? = nil,
        liveKind: String? = nil,
        rank: String = "",
        kind: String? = nil,
        parentId: String? = nil,
        progress: GoalProgress? = nil,
        key: String? = nil
    ) {
        self.id = id
        projectId = "p"
        self.key = key
        self.column = column
        self.rank = rank
        self.title = title
        self.threadId = threadId
        self.badge = badge
        self.queuePosition = queuePosition
        self.liveKind = liveKind
        createdBy = nil
        createdByAccount = nil
        updatedAt = ""
        self.kind = kind
        self.parentId = parentId
        self.progress = progress
    }

    /// The badge's words, with the board's variants (`Queued #2`, `Reviewing…`, `Testing…`).
    public var badgeText: String? {
        guard let badge else { return nil }
        switch badge {
        case .queued: return queuePosition.map { "Queued #\($0)" } ?? "Queued"
        case .starting:
            if liveKind == "setup" { return "Setting up e2e…" }
            if liveKind == "review" { return "Reviewing…" }
            if column == "test" { return "Testing…" }
            return "Starting…"
        case .running: return "Running"
        case .needsApproval: return "Needs approval"
        case .interrupted: return "Interrupted"
        case .failed: return "Failed"
        case .testsFailed: return "Tests failed"
        case .testError: return "Test error"
        case .reviewing: return "Reviewing"
        case .reviewError: return "Review error"
        case .roundsExhausted: return "Rounds used up"
        case .ruleFile: return "Rule files changed"
        case .secretFound: return "Secret found"
        case .harnessError: return "Harness error"
        case let .other(raw): return raw.replacingOccurrences(of: "-", with: " ").capitalizedFirst
        }
    }
}

/// Goals 2: a goal's progress, its resolved cards of all of them ("3/5").
public struct GoalProgress: Decodable, Equatable, Sendable {
    public let done: Int
    public let total: Int

    public init(done: Int, total: Int) {
        self.done = done
        self.total = total
    }

    /// "3/5".
    public var text: String { "\(done)/\(total)" }
}

/// `Board`: one project's cards, sorted by column order then rank (as the host sends them).
public struct BoardSnapshot: Decodable, Equatable, Sendable {
    public let projectId: String
    public let cards: [BoardCard]

    enum CodingKeys: String, CodingKey { case projectId, cards }

    public init(projectId: String, cards: [BoardCard]) {
        self.projectId = projectId
        self.cards = cards
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projectId = (try? c.decode(String.self, forKey: .projectId)) ?? ""
        cards = (try? c.decode(LossyArray<BoardCard>.self, forKey: .cards))?.elements ?? []
    }

    /// A column's cards in board order (the host's: column order, then rank). Goals 2: a goal is
    /// never a card in a column (the header shows it). Unified Verify combines `review` and `test`.
    public func cards(in column: BoardColumn) -> [BoardCard] {
        cards.filter { column.matches(wire: $0.column) && !$0.isGoal }
    }

    /// Cards with an attention flag, per column (the picker's badges).
    public func attentionCount(in column: BoardColumn) -> Int {
        cards(in: column).filter { $0.badge?.isAttention == true }.count
    }

    /// Goals 2: the board's goals that are not archived, in board order.
    public var goals: [BoardCard] { cards.filter { $0.isGoal && !$0.isArchived } }

    /// Goals 2: a child card's goal (nil for a card of no goal, or a goal this snapshot lacks).
    public func goal(of card: BoardCard) -> BoardCard? {
        guard let parentId = card.parentId else { return nil }
        return cards.first { $0.id == parentId && $0.isGoal }
    }

    /// The column the picker opens on: the first one with a card that needs the owner, else the
    /// first with live work, else In progress.
    public var suggestedColumn: BoardColumn {
        if let c = BoardColumn.allCases.first(where: { attentionCount(in: $0) > 0 }) { return c }
        if let c = BoardColumn.allCases.first(where: { col in cards.contains { col.matches(wire: $0.column) && $0.badge?.tone == .live } }) { return c }
        return .inProgress
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
