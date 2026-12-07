import Foundation

// The board as the phone reads it (iPhone spec §7.3: a column picker, cards, attention flags as
// badges; tap opens the card's thread). Mirrors `Board` / `BoardCard` in
// `packages/contracts/src/board.ts`, tolerant as every mirror here (spec §3): an unknown column or
// badge keeps the card, read neutrally; a card that doesn't decode is dropped, not the board.

/// `BOARD_COLUMNS` with `BOARD_COLUMN_LABELS`.
public enum BoardColumn: String, CaseIterable, Equatable, Sendable, Identifiable {
    case backlog
    case todo
    case inProgress = "in_progress"
    case review
    case test
    case merge
    case done

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .backlog: return "Backlog"
        case .todo: return "To do"
        case .inProgress: return "In progress"
        case .review: return "Code Review"
        case .test: return "Test (e2e)"
        case .merge: return "Merge"
        case .done: return "Done"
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
    public let updatedAt: String

    public var columnKind: BoardColumn? { BoardColumn(rawValue: column) }

    enum CodingKeys: String, CodingKey { case id, projectId, column, rank, title, threadId, badge, queuePosition, liveKind, createdBy, updatedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = (try? c.decode(String.self, forKey: .projectId)) ?? ""
        column = try c.decode(String.self, forKey: .column)
        rank = (try? c.decode(String.self, forKey: .rank)) ?? ""
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        threadId = try? c.decodeIfPresent(String.self, forKey: .threadId)
        badge = (try? c.decodeIfPresent(String.self, forKey: .badge)).flatMap { $0.map(CardBadge.init(raw:)) }
        queuePosition = try? c.decodeIfPresent(Int.self, forKey: .queuePosition)
        liveKind = try? c.decodeIfPresent(String.self, forKey: .liveKind)
        createdBy = try? c.decodeIfPresent(String.self, forKey: .createdBy)
        updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }

    public init(id: String, column: String, title: String, threadId: String? = nil, badge: CardBadge? = nil, queuePosition: Int? = nil, liveKind: String? = nil, rank: String = "") {
        self.id = id
        projectId = "p"
        self.column = column
        self.rank = rank
        self.title = title
        self.threadId = threadId
        self.badge = badge
        self.queuePosition = queuePosition
        self.liveKind = liveKind
        createdBy = nil
        updatedAt = ""
    }

    /// The badge's words, with the board's variants (`Queued #2`, `Reviewing…`, `Testing…`).
    public var badgeText: String? {
        guard let badge else { return nil }
        switch badge {
        case .queued: return queuePosition.map { "Queued #\($0)" } ?? "Queued"
        case .starting:
            if liveKind == "setup" { return "Setting up e2e…" }
            if liveKind == "review" { return "Reviewing…" }
            if column == BoardColumn.test.rawValue { return "Testing…" }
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
        cards = ((try? c.decode([JSONValue].self, forKey: .cards)) ?? []).compactMap { try? $0.decode(BoardCard.self) }
    }

    /// A column's cards in board order (the host's: column order, then rank).
    public func cards(in column: BoardColumn) -> [BoardCard] {
        cards.filter { $0.column == column.rawValue }
    }

    /// Cards with an attention flag, per column (the picker's badges).
    public func attentionCount(in column: BoardColumn) -> Int {
        cards.filter { $0.column == column.rawValue && $0.badge?.isAttention == true }.count
    }

    /// The column the picker opens on: the first one with a card that needs the owner, else the
    /// first with live work, else In progress.
    public var suggestedColumn: BoardColumn {
        if let c = BoardColumn.allCases.first(where: { attentionCount(in: $0) > 0 }) { return c }
        if let c = BoardColumn.allCases.first(where: { col in cards.contains { $0.column == col.rawValue && $0.badge?.tone == .live } }) { return c }
        return .inProgress
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
