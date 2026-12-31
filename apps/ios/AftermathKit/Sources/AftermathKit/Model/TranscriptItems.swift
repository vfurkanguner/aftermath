import Foundation

// MARK: - Block-level virtualized transcript model

/// Visual grouping of adjacent markdown blocks so prose reads continuously while keeping every
/// virtualized cell compact (~1–2 blocks) for smooth 120 FPS recycling and zero-jump height sizing.
public enum MarkdownChunk: Equatable, Sendable {
    case words([MarkdownBlock])
    case code(language: String?, text: String)
    case quote([MarkdownBlock])
    case table(String)
    case rule

    public static func chunks(_ blocks: [MarkdownBlock], maxWordsPerChunk: Int = 2) -> [MarkdownChunk] {
        var out: [MarkdownChunk] = []
        for block in blocks {
            switch block {
            case .heading, .paragraph, .list:
                if case let .words(before)? = out.last, before.count < maxWordsPerChunk {
                    out[out.count - 1] = .words(before + [block])
                } else {
                    out.append(.words([block]))
                }
            case let .code(language, text):
                out.append(.code(language: language, text: text))
            case let .quote(inner):
                out.append(.quote(inner))
            case let .table(text):
                out.append(.table(text))
            case .rule:
                out.append(.rule)
            }
        }
        return out
    }
}

/// Top spacing before a transcript row, preserving the exact visual rhythm of turns, blocks, and prose.
public enum TranscriptRowSpacing: Equatable, Sendable {
    case none
    case prose   // between markdown chunks inside one text block (Theme.Space.s3)
    case block   // between blocks inside one turn (Theme.Space.s4)
    case turn    // between turns / transcript sections (Theme.Space.s6)
}

/// One virtualized row in a thread transcript. Each row carries a stable `id` across streaming
/// deltas so `UICollectionView` reconfigures cells in place instead of recreating them.
public struct TranscriptItem: Equatable, Sendable, Identifiable {
    public enum Kind: Equatable, Sendable {
        case userBubble(text: String, attachments: [AttachmentRef], actor: Actor?)
        case prose(blocks: [MarkdownBlock], streaming: Bool)
        case code(language: String?, text: String)
        case quote(blocks: [MarkdownBlock], streaming: Bool)
        case table(text: String)
        case rule
        case workFold(turn: TurnView, steps: [TurnStep])
        case approval(ApprovalPart, turnRunning: Bool)
        case notice(text: String)
        /// `title`: the asking chat's now, from the screen; nil once it is gone.
        case peerAsked(PeerAsked, title: String?)
        case turnEnding(turn: TurnView, last: Bool, queueStopped: Bool, agentName: String, answerText: String?)
        case bot(BotRow, Bot, turn: TurnView, place: BotPlace)
    }

    /// What only a bot's conversation has: what set a turn off, who wrote it, how it will work, the keys
    /// it used, the list it shows, and what it still asks before it is on.
    public enum BotRow: String, Equatable, Sendable { case cause, who, thinks, keys, shown, after }

    public let id: String
    public let turnId: String
    public let topSpacing: TranscriptRowSpacing
    public let kind: Kind

    public init(id: String, turnId: String, topSpacing: TranscriptRowSpacing, kind: Kind) {
        self.id = id
        self.turnId = turnId
        self.topSpacing = topSpacing
        self.kind = kind
    }

    /// Rough character-based initial height estimate used ONLY before a row has ever been measured.
    /// Keeps first-time upward scrolling smooth even before exact TextKit measurements are cached.
    public func estimatedHeight(fontSize: Double, contentWidth: Double) -> Double {
        let width = max(contentWidth, 200)
        let charsPerLine = max(18.0, (width / max(fontSize * 0.56, 8.0)))
        let lineHeight = fontSize * 1.47
        switch kind {
        case let .userBubble(text, attachments, _):
            let bubbleChars = max(14.0, charsPerLine * 0.78)
            let lines = Self.estimateLines(text, charsPerLine: bubbleChars)
            let media = Double(attachments.count) * 180.0
            return max(48.0, Double(lines) * (fontSize * 1.37) + 28.0 + media)
        case let .prose(blocks, _):
            var total = 0.0
            for block in blocks {
                switch block {
                case let .heading(_, t):
                    total += Double(Self.estimateLines(t, charsPerLine: charsPerLine * 0.85)) * (lineHeight * 1.2) + 12.0
                case let .paragraph(t):
                    total += Double(Self.estimateLines(t, charsPerLine: charsPerLine)) * lineHeight + 12.0
                case let .list(_, _, items):
                    for item in items {
                        total += Double(Self.estimateLines(item.text, charsPerLine: max(12.0, charsPerLine - 4.0))) * lineHeight + 6.0
                    }
                default:
                    total += 28.0
                }
            }
            return max(24.0, total)
        case let .code(_, text):
            let lineCount = max(1, min(40, text.utf8.filter { $0 == 0x0A }.count + 1))
            return 44.0 + Double(lineCount) * (fontSize * 1.15) + 16.0
        case let .quote(blocks, _):
            return max(40.0, Double(blocks.count) * lineHeight * 2.0 + 16.0)
        case let .table(text):
            let rows = max(2, min(30, text.utf8.filter { $0 == 0x0A }.count + 1))
            return Double(rows) * (fontSize * 1.15) + 16.0
        case .rule:
            return 8.0
        case .workFold:
            return 44.0
        case .approval:
            return 160.0
        case .notice:
            return 28.0
        case .peerAsked:
            return 44.0
        case let .turnEnding(turn, _, _, _, answerText):
            if turn.state == .failed { return 140.0 }
            if answerText != nil, turn.changes?.count ?? 0 > 0 { return 88.0 }
            return 44.0
        case let .bot(row, _, turn, _):
            switch row {
            case .shown: return 60.0 * Double(max(1, turn.botItems.count))
            case .after: return 240.0
            case .cause, .thinks: return 44.0
            case .who, .keys: return 24.0
            }
        }
    }

    private static func estimateLines(_ text: String, charsPerLine: Double) -> Int {
        guard !text.isEmpty else { return 1 }
        var lines = 0
        var run = 0
        for byte in text.utf8 {
            if byte == 0x0A {
                lines += max(1, Int(ceil(Double(max(1, run)) / charsPerLine)))
                run = 0
            } else {
                run += 1
            }
        }
        lines += max(1, Int(ceil(Double(max(1, run)) / charsPerLine)))
        return max(1, lines)
    }
}

/// Incrementally builds and caches `[TranscriptItem]` across turns.
/// Completed turns are O(1) cache hits; only the actively streaming turn is incrementally updated,
/// using `Markdown.StreamSplitCursor` so streaming scans O(delta) bytes instead of O(N) per tick.
public final class TranscriptBuilder {
    private struct CachedTurn {
        let turn: TurnView
        let last: Bool
        let queueStopped: Bool
        let agentName: String
        let isFirstTurn: Bool
        let bot: Bot?
        let place: BotPlace?
        let items: [TranscriptItem]
    }

    private struct StreamMarkdownCache {
        var text: String = ""
        var cursor = Markdown.StreamSplitCursor()
        var stableByteOffset: Int = 0
        var stableChunks: [MarkdownChunk] = []
    }

    private var turnCache: [String: CachedTurn] = [:]
    private var streamCache: [String: StreamMarkdownCache] = [:]
    private var markdownBlocksCache: [String: [MarkdownBlock]] = [:]

    public init() {}

    public func reset() {
        turnCache.removeAll(keepingCapacity: false)
        streamCache.removeAll(keepingCapacity: false)
        markdownBlocksCache.removeAll(keepingCapacity: false)
    }

    /// Builds the flattened virtual list of rows for `turns`, reusing cached rows for unchanged turns.
    /// `bot`: whose conversation it is.
    public func build(turns: [TurnView], queueStopped: Bool, agentName: String, bot: Bot? = nil) -> [TranscriptItem] {
        let places = bot.map { turns.botPlaces(setUp: $0.isSetUp, stands: [.connect, .tried, .hello].contains($0.step)) } ?? []
        var all: [TranscriptItem] = []
        all.reserveCapacity(turns.count * 4)
        let lastId = turns.last?.id

        var liveIds = Set<String>(minimumCapacity: turns.count)
        for (idx, turn) in turns.enumerated() {
            liveIds.insert(turn.id)
            let isFirst = idx == 0
            let isLast = turn.id == lastId
            let place = places.isEmpty ? nil : places[idx]
            if let hit = turnCache[turn.id],
               hit.turn == turn,
               hit.last == isLast,
               hit.queueStopped == queueStopped,
               hit.agentName == agentName,
               hit.isFirstTurn == isFirst,
               hit.bot == bot,
               hit.place == place {
                all.append(contentsOf: hit.items)
                continue
            }
            let built = buildTurn(turn, isFirst: isFirst, last: isLast, queueStopped: queueStopped, agentName: agentName, bot: bot, place: place)
            turnCache[turn.id] = CachedTurn(
                turn: turn,
                last: isLast,
                queueStopped: queueStopped,
                agentName: agentName,
                isFirstTurn: isFirst,
                bot: bot,
                place: place,
                items: built
            )
            all.append(contentsOf: built)
        }

        // Drop evicted/rewound turns so caches never grow unbounded.
        if turnCache.count > liveIds.count + 16 {
            turnCache = turnCache.filter { liveIds.contains($0.key) }
            streamCache = streamCache.filter { key, _ in
                if let colon = key.firstIndex(of: ":") { return liveIds.contains(String(key[..<colon])) }
                return false
            }
        }
        if markdownBlocksCache.count > 600 {
            markdownBlocksCache.removeAll(keepingCapacity: true)
        }
        return all
    }

    private func buildTurn(_ turn: TurnView, isFirst: Bool, last: Bool, queueStopped: Bool, agentName: String, bot: Bot?, place: BotPlace?) -> [TranscriptItem] {
        var rows: [TranscriptItem] = []
        let running = turn.state == .running
        let planning = bot != nil && place?.talk == true
        // While they talk its job over: only what it says; how it came to that is of no use here.
        // A question or a permission stays: it waits for an answer.
        let blocks = !planning ? turn.blocks : turn.blocks.filter {
            switch $0 {
            case .text: !running
            case .approval: true
            default: false
            }
        }
        var wroteFirstRow = false

        func spacing(_ inside: TranscriptRowSpacing) -> TranscriptRowSpacing {
            if !wroteFirstRow {
                wroteFirstRow = true
                return isFirst ? .none : .turn
            }
            return inside
        }

        func add(_ row: TranscriptItem.BotRow) {
            guard let bot, let place else { return }
            rows.append(TranscriptItem(id: "b:\(turn.id):\(row.rawValue)", turnId: turn.id, topSpacing: spacing(.block), kind: .bot(row, bot, turn: turn, place: place)))
        }

        if let cause = turn.cause {
            // The try stands by itself: nobody asked for it, and nothing outside did.
            if cause.kind != "try" { add(.cause) }
        } else if !turn.userText.isEmpty || !turn.userAttachments.isEmpty {
            if bot?.shared == true { add(.who) }
            rows.append(TranscriptItem(
                id: "u:\(turn.id)",
                turnId: turn.id,
                topSpacing: spacing(.block),
                kind: .userBubble(text: turn.userText, attachments: turn.userAttachments, actor: bot?.shared == true ? nil : turn.userActor)
            ))
        }

        if planning, running { add(.thinks) }

        let writing = turn.writing
        for block in blocks {
            switch block {
            case let .text(blockId, text):
                let isStreamingBlock = blockId == writing
                let chunks = markdownChunks(turnId: turn.id, blockId: blockId, text: text, streaming: isStreamingBlock)
                for (runIndex, chunk) in chunks.enumerated() {
                    let rowSpacing = runIndex == 0 ? spacing(.block) : spacing(.prose)
                    let rowId = "m:\(turn.id):\(blockId):\(runIndex)"
                    let isStreamingTail = isStreamingBlock && runIndex == chunks.count - 1
                    switch chunk {
                    case let .words(wordBlocks):
                        rows.append(TranscriptItem(
                            id: rowId,
                            turnId: turn.id,
                            topSpacing: rowSpacing,
                            kind: .prose(blocks: wordBlocks, streaming: isStreamingTail)
                        ))
                    case let .code(language, codeText):
                        rows.append(TranscriptItem(
                            id: rowId,
                            turnId: turn.id,
                            topSpacing: rowSpacing,
                            kind: .code(language: language, text: codeText)
                        ))
                    case let .quote(inner):
                        rows.append(TranscriptItem(
                            id: rowId,
                            turnId: turn.id,
                            topSpacing: rowSpacing,
                            kind: .quote(blocks: inner, streaming: isStreamingTail)
                        ))
                    case let .table(tableText):
                        rows.append(TranscriptItem(
                            id: rowId,
                            turnId: turn.id,
                            topSpacing: rowSpacing,
                            kind: .table(text: tableText)
                        ))
                    case .rule:
                        rows.append(TranscriptItem(
                            id: rowId,
                            turnId: turn.id,
                            topSpacing: rowSpacing,
                            kind: .rule
                        ))
                    }
                }
            case let .steps(blockId, steps):
                rows.append(TranscriptItem(
                    id: "w:\(turn.id):\(blockId)",
                    turnId: turn.id,
                    topSpacing: spacing(.block),
                    kind: .workFold(turn: turn, steps: steps)
                ))
            case let .approval(_, approval) where bot.map { $0.owner != nil || approval.botQuestion != nil } == true:
                // Asked under the conversation.
                break
            case let .approval(blockId, approval):
                rows.append(TranscriptItem(
                    id: "a:\(turn.id):\(blockId)",
                    turnId: turn.id,
                    topSpacing: spacing(.block),
                    kind: .approval(approval, turnRunning: running)
                ))
            case let .notice(blockId, text):
                rows.append(TranscriptItem(
                    id: "n:\(turn.id):\(blockId)",
                    turnId: turn.id,
                    topSpacing: spacing(.block),
                    kind: .notice(text: text)
                ))
            }
        }

        let answer = running || planning ? nil : lastAnswerText(turn)
        let showsEnding: Bool = {
            switch turn.state {
            // Its line of work says how it is.
            case .running: return false
            case .failed: return true
            case .interrupted: return !(last && queueStopped)
            case .completed: return answer != nil
            }
        }()

        if showsEnding || (!running && answer != nil) {
            rows.append(TranscriptItem(
                id: "e:\(turn.id)",
                turnId: turn.id,
                topSpacing: spacing(.block),
                kind: .turnEnding(turn: turn, last: last, queueStopped: queueStopped, agentName: agentName, answerText: answer)
            ))
        }

        if let bot, let place {
            if !running, !turn.keysUsed.isEmpty { add(.keys) }
            if !planning, !turn.botItems.isEmpty || !turn.handed.isEmpty { add(.shown) }
            if bot.follows(turn, place) { add(.after) }
        }

        for (i, note) in (turn.asked ?? []).enumerated() {
            rows.append(TranscriptItem(
                id: "q:\(turn.id):\(note.seq)",
                turnId: turn.id,
                topSpacing: i == 0 ? spacing(.block) : .none,
                kind: .peerAsked(note.asked, title: nil)
            ))
        }

        return rows
    }

    private func markdownChunks(turnId: String, blockId: Int, text: String, streaming: Bool) -> [MarkdownChunk] {
        let key = "\(turnId):\(blockId)"
        if streaming {
            var state = streamCache[key] ?? StreamMarkdownCache()
            if !text.hasPrefix(state.text) {
                state = StreamMarkdownCache()
            }
            state.text = text
            let (stable, tail) = Markdown.splitStreaming(text, cursor: &state.cursor)
            let stableBytes = stable.utf8.count
            if stableBytes != state.stableByteOffset {
                state.stableByteOffset = stableBytes
                state.stableChunks = stable.isEmpty ? [] : MarkdownChunk.chunks(cachedBlocks(stable), maxWordsPerChunk: 2)
            }
            streamCache[key] = state
            let tailChunks = tail.isEmpty ? [] : MarkdownChunk.chunks(Markdown.blocks(tail), maxWordsPerChunk: 2)
            return state.stableChunks + tailChunks
        } else {
            streamCache.removeValue(forKey: key)
            return MarkdownChunk.chunks(cachedBlocks(text), maxWordsPerChunk: 2)
        }
    }

    private func cachedBlocks(_ text: String) -> [MarkdownBlock] {
        if let hit = markdownBlocksCache[text] { return hit }
        let parsed = Markdown.blocks(text)
        markdownBlocksCache[text] = parsed
        return parsed
    }

    private func lastAnswerText(_ turn: TurnView) -> String? {
        for part in turn.parts.reversed() {
            if case let .text(_, text, nil) = part, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return text
            }
        }
        return nil
    }
}

// MARK: - Deterministic anti-jump scroll anchor state machine

/// Pure state machine governing chat auto-follow vs user reading position.
/// Invariants:
/// 1. The moment the user starts dragging upward, auto-follow disengages immediately (never fights the finger).
/// 2. Content growth from streaming NEVER unpins a pinned reader.
/// 3. Programmatic scrolling is strictly forbidden while `userInteracting == true`.
/// 4. Re-pinning occurs ONLY when the user scrolls back within `bottomSnapTolerance`, taps "to bottom", or sends a message.
public struct ScrollAnchorState: Equatable, Sendable {
    public private(set) var isPinnedToBottom: Bool = true
    public private(set) var userInteracting: Bool = false
    public private(set) var hasPositionedInitially: Bool = false
    public let bottomSnapTolerance: Double

    public init(bottomSnapTolerance: Double = 28) {
        self.bottomSnapTolerance = bottomSnapTolerance
    }

    public var shouldAutoFollow: Bool {
        isPinnedToBottom && !userInteracting
    }

    public mutating func markInitialPositionApplied() {
        hasPositionedInitially = true
    }

    public mutating func userBeganDragging() {
        userInteracting = true
    }

    /// Called from `scrollViewDidScroll`. Only user-driven scrolling may mutate `isPinnedToBottom`;
    /// layout or content-size changes while `!isDragging && !isDecelerating` never unpin.
    public mutating func didScroll(
        offsetY: Double,
        previousOffsetY: Double,
        distanceFromBottom: Double,
        isDragging: Bool,
        isDecelerating: Bool
    ) {
        guard isDragging || isDecelerating else { return }
        if isDragging, offsetY < previousOffsetY - 1.0, distanceFromBottom > 4.0 {
            // Immediate disengagement on the very first upward drag movement.
            isPinnedToBottom = false
            return
        }
        if distanceFromBottom <= bottomSnapTolerance {
            isPinnedToBottom = true
        } else if isDragging {
            isPinnedToBottom = false
        }
    }

    public mutating func userEndedScrolling(distanceFromBottom: Double) {
        userInteracting = false
        isPinnedToBottom = distanceFromBottom <= bottomSnapTolerance
    }

    public mutating func pinToBottom() {
        isPinnedToBottom = true
        userInteracting = false
    }

    /// Compensates `contentOffset.y` when an above-viewport cell's measured height changes while
    /// the user is scrolled up reading history, keeping the visible anchor stationary.
    public func compensatedOffsetY(currentOffsetY: Double, heightDeltaAboveViewport: Double, minOffsetY: Double) -> Double {
        guard !isPinnedToBottom, heightDeltaAboveViewport != 0 else { return currentOffsetY }
        return max(minOffsetY, currentOffsetY + heightDeltaAboveViewport)
    }
}

// MARK: - Fast-scroll chrome visibility state machine

/// Pure state machine that hides thread chrome (header & composer) during fast scrolling/flicks
/// and reveals it smoothly as soon as scrolling finishes.
public struct FastScrollChromeState: Equatable, Sendable {
    public private(set) var isHidden: Bool = false
    private var fastTravelAccumulator: Double = 0

    /// Minimum speed (pt/s) during an active drag to count toward hiding chrome.
    public let dragHideSpeedPtPerSec: Double
    /// Minimum continuous fast drag distance (pt) before hiding chrome.
    public let dragHideDistancePt: Double
    /// Minimum flick release velocity (pt/s) to hide chrome immediately on release.
    public let flickHideSpeedPtPerSec: Double
    /// Minimum scrollable overflow (pt) required before chrome hiding can activate.
    public let minScrollableRangePt: Double

    public init(
        dragHideSpeedPtPerSec: Double = 650,
        dragHideDistancePt: Double = 48,
        flickHideSpeedPtPerSec: Double = 850,
        minScrollableRangePt: Double = 120
    ) {
        self.dragHideSpeedPtPerSec = dragHideSpeedPtPerSec
        self.dragHideDistancePt = dragHideDistancePt
        self.flickHideSpeedPtPerSec = flickHideSpeedPtPerSec
        self.minScrollableRangePt = minScrollableRangePt
    }

    public mutating func beganDragging() {
        fastTravelAccumulator = 0
    }

    public mutating func didScroll(
        deltaY: Double,
        dtSeconds: Double,
        isDragging: Bool,
        isDecelerating: Bool,
        scrollableRange: Double,
        suppressed: Bool
    ) {
        if suppressed || scrollableRange < minScrollableRangePt {
            isHidden = false
            fastTravelAccumulator = 0
            return
        }
        guard isDragging || isDecelerating else { return }
        guard dtSeconds > 0.0005 else { return }
        let speed = abs(deltaY) / dtSeconds
        if speed >= dragHideSpeedPtPerSec {
            fastTravelAccumulator += abs(deltaY)
            if fastTravelAccumulator >= dragHideDistancePt {
                isHidden = true
            }
        } else if isDragging {
            fastTravelAccumulator = max(0, fastTravelAccumulator - abs(deltaY))
        }
    }

    /// `velocityPtPerSec`: release speed from `scrollViewWillEndDragging` (`abs(velocity.y) * 1000`).
    public mutating func willEndDragging(
        velocityPtPerSec: Double,
        willDecelerate: Bool,
        scrollableRange: Double,
        suppressed: Bool
    ) {
        if suppressed || scrollableRange < minScrollableRangePt {
            isHidden = false
            fastTravelAccumulator = 0
            return
        }
        if willDecelerate, abs(velocityPtPerSec) >= flickHideSpeedPtPerSec {
            isHidden = true
        } else if !willDecelerate {
            isHidden = false
            fastTravelAccumulator = 0
        }
    }

    public mutating func didEndScrolling() {
        isHidden = false
        fastTravelAccumulator = 0
    }
}

