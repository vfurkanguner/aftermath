import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// Imperative scroll request emitted by `ThreadScreen` (jump to bottom button, user send, or Find-in-thread).
struct TranscriptScrollCommand: Equatable {
    enum Target: Equatable {
        case bottom(animated: Bool)
        case turn(String, animated: Bool)
    }

    let id: Int
    let target: Target
}

/// True virtualized `UICollectionView` chat transcript with cell recycling, native TextKit 1
/// prose/bubble hot-path cells, exact height caching, and zero-jump scroll pinning.
struct TranscriptCollectionView: UIViewRepresentable {
    let host: HostModel
    let model: ThreadModel
    let turns: [AftermathKit.TurnView]
    let loaded: Bool
    let error: String?
    let queueStopped: Bool
    let agentName: String
    /// Whose conversation it is, when a bot's.
    let bot: Bot?
    let children: [ThreadNode]
    let waiting: [WaitingMessage]
    let dictating: Bool
    let topChromeInset: CGFloat
    let bottomChromeInset: CGFloat
    let suppressChromeHide: Bool
    let scrollCommand: TranscriptScrollCommand?
    @Binding var atBottom: Bool
    @Binding var chromeHidden: Bool
    let onOpenChild: (String) -> Void
    let onEditWaiting: (WaitingMessage) -> Void

    @Environment(\.messageSize) private var messageSize
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.showToast) private var showToast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> TranscriptUICollectionView {
        let layout = UICollectionViewFlowLayout()
        layout.scrollDirection = .vertical
        layout.minimumLineSpacing = 0
        layout.minimumInteritemSpacing = 0
        layout.estimatedItemSize = .zero
        layout.sectionInset = .zero

        let cv = TranscriptUICollectionView(frame: .zero, collectionViewLayout: layout)
        cv.backgroundColor = .clear
        cv.alwaysBounceVertical = true
        cv.showsVerticalScrollIndicator = false
        cv.showsHorizontalScrollIndicator = false
        cv.keyboardDismissMode = .interactive
        cv.contentInsetAdjustmentBehavior = .never
        cv.contentInset = UIEdgeInsets(top: topChromeInset + Theme.Space.s3, left: 0, bottom: bottomChromeInset + Theme.Space.s3, right: 0)
        cv.accessibilityIdentifier = "thread-screen"
        cv.delegate = context.coordinator

        cv.onGeometryChanged = { [weak coordinator = context.coordinator] widthChanged in
            coordinator?.handleViewportGeometryChange(widthChanged: widthChanged)
        }

        context.coordinator.attach(to: cv)
        return cv
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: TranscriptUICollectionView, context: Context) -> CGSize? {
        let w = proposal.width ?? uiView.bounds.width
        let h = proposal.height ?? uiView.bounds.height
        return CGSize(width: w, height: h)
    }

    func updateUIView(_ uiView: TranscriptUICollectionView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.sync(
            collectionView: uiView,
            messageSize: messageSize,
            isDark: colorScheme == .dark,
            showToast: showToast,
            reduceMotion: reduceMotion
        )
    }
}

// MARK: - Internal entry model

private enum TranscriptEntry: Equatable {
    case loading
    case empty
    /// How a bot's conversation begins; `quiet`: nothing was said yet.
    case beginning(Bot, quiet: Bool)
    case item(TranscriptItem)
    case children([ThreadNode])
    case error(String)
    case waiting(WaitingMessage, hostName: String, editable: Bool)

    var id: String {
        switch self {
        case .loading: return "sys:loading"
        case .empty: return "sys:empty"
        case .beginning: return "sys:beginning"
        case let .item(item): return item.id
        case .children: return "sys:children"
        case .error: return "sys:error"
        case let .waiting(message, _, _): return "wait:\(message.id)"
        }
    }

    var turnId: String? {
        if case let .item(item) = self { return item.turnId }
        return nil
    }

    var topInset: CGFloat {
        switch self {
        case .loading, .empty, .beginning:
            return 0
        case let .item(item):
            switch item.topSpacing {
            case .none: return 0
            case .prose: return Theme.Space.s3
            case .block: return Theme.Space.s4
            case .turn: return Theme.Space.s6
            }
        case .children, .error, .waiting:
            return Theme.Space.s6
        }
    }
}

// MARK: - Custom UICollectionView subclass for keyboard/safe-area inset tracking

final class TranscriptUICollectionView: UICollectionView {
    var onGeometryChanged: ((_ widthChanged: Bool) -> Void)?
    private var lastBoundsSize: CGSize = .zero

    override func layoutSubviews() {
        super.layoutSubviews()
        let size = bounds.size
        guard size.width > 0, size.height > 0 else { return }
        let widthChanged = abs(size.width - lastBoundsSize.width) > 0.5
        let heightChanged = abs(size.height - lastBoundsSize.height) > 0.5
        if widthChanged || heightChanged {
            lastBoundsSize = size
            onGeometryChanged?(widthChanged)
        }
    }
}

// MARK: - Coordinator (DiffableDataSource + Height Cache + ScrollAnchorState)

extension TranscriptCollectionView {
    @MainActor
    final class Coordinator: NSObject, UICollectionViewDelegate, UICollectionViewDelegateFlowLayout {
        var parent: TranscriptCollectionView
        private weak var collectionView: TranscriptUICollectionView?
        private var dataSource: UICollectionViewDiffableDataSource<Int, String>!

        private let builder = TranscriptBuilder()
        private var entries: [TranscriptEntry] = []
        private var entriesById: [String: TranscriptEntry] = [:]
        private var measuredHostedHeights: [String: CGFloat] = [:]
        private var expandedWorkFolds: Set<String> = []

        private var scrollState = ScrollAnchorState(bottomSnapTolerance: Theme.Space.s6)
        private var chromeState = FastScrollChromeState()
        private var lastObservedOffsetY: CGFloat = 0
        private var lastScrollTimestamp: CFTimeInterval = 0
        private var reportedAtBottom = true
        private var reportedChromeHidden = false
        private var lastHandledCommandId: Int?

        private var currentMessageSize: CGFloat = MessageText.size(MessageText.standard)
        private var currentIsDark = true
        private var currentShowToast: (String) -> Void = { _ in }
        private var currentReduceMotion = false

        private var proseRegistration: UICollectionView.CellRegistration<ProseCollectionCell, String>!
        private var bubbleRegistration: UICollectionView.CellRegistration<UserBubbleCollectionCell, String>!
        private var hostedRegistration: UICollectionView.CellRegistration<HostedTranscriptCell, String>!

        init(parent: TranscriptCollectionView) {
            self.parent = parent
        }

        func attach(to collectionView: TranscriptUICollectionView) {
            self.collectionView = collectionView

            proseRegistration = UICollectionView.CellRegistration<ProseCollectionCell, String> { [weak self] cell, _, id in
                guard let self, case let .item(item)? = self.entriesById[id], case let .prose(blocks, streaming) = item.kind else { return }
                let attributed = self.proseAttributed(blocks: blocks, streaming: streaming)
                cell.configure(
                    attributed: attributed,
                    topInset: self.topInset(for: id),
                    startsWithHeading: Self.startsWithHeading(blocks)
                )
            }

            bubbleRegistration = UICollectionView.CellRegistration<UserBubbleCollectionCell, String> { [weak self] cell, _, id in
                guard let self, case let .item(item)? = self.entriesById[id], case let .userBubble(text, _, _) = item.kind else { return }
                let attributed = MessageWords.plain(
                    text,
                    role: .body,
                    mono: false,
                    leading: MessageText.bubbleLeading,
                    color: Theme.text,
                    size: self.currentMessageSize,
                    dark: self.currentIsDark
                )
                cell.configure(attributed: attributed, topInset: self.topInset(for: id))
            }

            hostedRegistration = UICollectionView.CellRegistration<HostedTranscriptCell, String> { [weak self] cell, _, id in
                guard let self, let entry = self.entriesById[id] else { return }
                self.configureHostedCell(cell, entry: entry)
            }

            dataSource = UICollectionViewDiffableDataSource<Int, String>(collectionView: collectionView) { [weak self] cv, indexPath, id in
                guard let self, let entry = self.entriesById[id] else {
                    return cv.dequeueConfiguredReusableCell(using: self!.hostedRegistration, for: indexPath, item: id)
                }
                if case let .item(item) = entry {
                    switch item.kind {
                    case .prose:
                        return cv.dequeueConfiguredReusableCell(using: self.proseRegistration, for: indexPath, item: id)
                    case let .userBubble(text, attachments, actor) where !text.isEmpty && attachments.isEmpty && actor == nil:
                        return cv.dequeueConfiguredReusableCell(using: self.bubbleRegistration, for: indexPath, item: id)
                    default:
                        break
                    }
                }
                return cv.dequeueConfiguredReusableCell(using: self.hostedRegistration, for: indexPath, item: id)
            }
        }

        // MARK: sync from SwiftUI

        func sync(
            collectionView: TranscriptUICollectionView,
            messageSize: CGFloat,
            isDark: Bool,
            showToast: @escaping (String) -> Void,
            reduceMotion: Bool
        ) {
            let styleChanged = abs(currentMessageSize - messageSize) > 0.1 || currentIsDark != isDark
            currentMessageSize = messageSize
            currentIsDark = isDark
            currentShowToast = showToast
            currentReduceMotion = reduceMotion

            // Keep top/bottom chrome insets synchronized with measured header/composer heights
            // (hiding chrome uses GPU transform/opacity only, so these stay constant during scroll).
            let targetTopInset = parent.topChromeInset + Theme.Space.s3
            let targetBottomInset = parent.bottomChromeInset + Theme.Space.s3
            let insetsChanged = abs(collectionView.contentInset.top - targetTopInset) > 0.5
                || abs(collectionView.contentInset.bottom - targetBottomInset) > 0.5
            if insetsChanged {
                collectionView.contentInset = UIEdgeInsets(top: targetTopInset, left: 0, bottom: targetBottomInset, right: 0)
                if scrollState.shouldAutoFollow, collectionView.bounds.height > 0 {
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    applyBottomOffset(in: collectionView)
                    CATransaction.commit()
                }
            }

            if parent.suppressChromeHide && chromeState.isHidden {
                chromeState.didEndScrolling()
                publishChromeHiddenIfChanged()
            }

            let newEntries = buildEntries()
            let oldIds = entries.map(\.id)
            let newIds = newEntries.map(\.id)

            var changedExistingIds: [String] = []
            var nextById: [String: TranscriptEntry] = Dictionary(minimumCapacity: newEntries.count)
            for entry in newEntries {
                let id = entry.id
                nextById[id] = entry
                if let prev = entriesById[id], prev != entry {
                    changedExistingIds.append(id)
                }
            }

            let idsChanged = oldIds != newIds
            let hasStructuralOrContentChanges = idsChanged || !changedExistingIds.isEmpty || styleChanged

            entries = newEntries
            entriesById = nextById

            if styleChanged {
                measuredHostedHeights.removeAll(keepingCapacity: true)
            } else {
                for id in changedExistingIds {
                    measuredHostedHeights.removeValue(forKey: id)
                }
            }

            if hasStructuralOrContentChanges {
                if idsChanged {
                    var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
                    snapshot.appendSections([0])
                    snapshot.appendItems(newIds, toSection: 0)
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    dataSource.apply(snapshot, animatingDifferences: false)
                    CATransaction.commit()
                }

                if styleChanged {
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    reconfigureVisibleCells(in: collectionView)
                    collectionView.collectionViewLayout.invalidateLayout()
                    CATransaction.commit()
                } else if !changedExistingIds.isEmpty {
                    updateChangedVisibleCells(changedExistingIds, in: collectionView)
                }

                if !scrollState.hasPositionedInitially, parent.loaded, !newEntries.isEmpty, collectionView.bounds.height > 0 {
                    scrollState.markInitialPositionApplied()
                    pinOffsetToBottomImmediately(in: collectionView)
                } else if scrollState.shouldAutoFollow, collectionView.bounds.height > 0 {
                    pinOffsetToBottomImmediately(in: collectionView)
                }
            }

            // Handle explicit scroll commands (to-bottom button, user send, or Find in thread).
            if let command = parent.scrollCommand, command.id != lastHandledCommandId {
                lastHandledCommandId = command.id
                execute(command, in: collectionView)
            }
        }

        private func buildEntries() -> [TranscriptEntry] {
            var out: [TranscriptEntry] = []
            if !parent.loaded {
                out.append(.loading)
            } else if let bot = parent.bot, bot.owner == nil {
                out.append(.beginning(bot, quiet: parent.turns.isEmpty && parent.waiting.isEmpty))
            } else if parent.turns.isEmpty, parent.waiting.isEmpty {
                out.append(.empty)
            }
            if !parent.turns.isEmpty {
                let items = builder.build(
                    turns: parent.turns,
                    queueStopped: parent.queueStopped,
                    agentName: parent.agentName,
                    bot: parent.bot
                )
                out.reserveCapacity(items.count + parent.waiting.count + 4)
                for item in items {
                    // Its chat's title is part of the row, so a rename or a deletion draws it again.
                    if case let .peerAsked(asked, _) = item.kind {
                        let title = parent.host.thread(asked.threadId)?.title
                        out.append(.item(TranscriptItem(id: item.id, turnId: item.turnId, topSpacing: item.topSpacing, kind: .peerAsked(asked, title: title))))
                    } else {
                        out.append(.item(item))
                    }
                }
            }
            if !parent.children.isEmpty {
                out.append(.children(parent.children))
            }
            if let error = parent.error {
                out.append(.error(error))
            }
            let hostName = parent.host.name
            let editable = !parent.dictating
            for message in parent.waiting {
                out.append(.waiting(message, hostName: hostName, editable: editable))
            }
            return out
        }

        private func reconfigureVisibleCells(in collectionView: UICollectionView) {
            for indexPath in collectionView.indexPathsForVisibleItems {
                guard let id = dataSource.itemIdentifier(for: indexPath),
                      let entry = entriesById[id],
                      let cell = collectionView.cellForItem(at: indexPath)
                else { continue }
                applyEntry(entry, to: cell)
            }
        }

        private func cellMatchesEntry(_ cell: UICollectionViewCell, entry: TranscriptEntry) -> Bool {
            if case let .item(item) = entry {
                switch item.kind {
                case .prose:
                    return cell is ProseCollectionCell
                case let .userBubble(text, attachments, actor) where !text.isEmpty && attachments.isEmpty && actor == nil:
                    return cell is UserBubbleCollectionCell
                default:
                    return cell is HostedTranscriptCell
                }
            }
            return cell is HostedTranscriptCell
        }

        /// In-place update for streaming deltas: mutates matching visible cells without flashing,
        /// and reloads items whose cell class changed (e.g. streaming `.prose` turning into `.code`
        /// or `.table`) so `UICollectionView` dequeues the right cell type.
        private func updateChangedVisibleCells(_ ids: [String], in collectionView: UICollectionView) {
            var needsLayout = false
            var reloadIds: [String] = []
            for id in ids {
                guard let entry = entriesById[id] else { continue }
                if let indexPath = dataSource.indexPath(for: id),
                   let cell = collectionView.cellForItem(at: indexPath) {
                    if cellMatchesEntry(cell, entry: entry) {
                        applyEntry(entry, to: cell)
                        needsLayout = true
                    } else {
                        reloadIds.append(id)
                    }
                } else {
                    needsLayout = true
                }
            }
            if !reloadIds.isEmpty {
                var snapshot = dataSource.snapshot()
                let valid = reloadIds.filter { snapshot.indexOfItem($0) != nil }
                if !valid.isEmpty {
                    snapshot.reloadItems(valid)
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    dataSource.apply(snapshot, animatingDifferences: false)
                    CATransaction.commit()
                }
            }
            guard needsLayout else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            collectionView.collectionViewLayout.invalidateLayout()
            collectionView.layoutIfNeeded()
            CATransaction.commit()
        }

        private func applyEntry(_ entry: TranscriptEntry, to cell: UICollectionViewCell) {
            if let proseCell = cell as? ProseCollectionCell,
               case let .item(item) = entry,
               case let .prose(blocks, streaming) = item.kind {
                let attributed = proseAttributed(blocks: blocks, streaming: streaming)
                proseCell.configure(
                    attributed: attributed,
                    topInset: entry.topInset,
                    startsWithHeading: Self.startsWithHeading(blocks)
                )
            } else if let bubbleCell = cell as? UserBubbleCollectionCell,
                      case let .item(item) = entry,
                      case let .userBubble(text, _, _) = item.kind {
                let attributed = MessageWords.plain(
                    text,
                    role: .body,
                    mono: false,
                    leading: MessageText.bubbleLeading,
                    color: Theme.text,
                    size: currentMessageSize,
                    dark: currentIsDark
                )
                bubbleCell.configure(attributed: attributed, topInset: entry.topInset)
            } else if let hostedCell = cell as? HostedTranscriptCell {
                configureHostedCell(hostedCell, entry: entry)
            }
        }

        // MARK: hosted cell configuration

        /// Whether a row that opens is open; a change measures it again.
        private func foldBinding(_ id: String) -> Binding<Bool> {
            Binding(
                get: { [weak self] in self?.expandedWorkFolds.contains(id) ?? false },
                set: { [weak self] isOpen in
                    guard let self else { return }
                    if isOpen { self.expandedWorkFolds.insert(id) } else { self.expandedWorkFolds.remove(id) }
                    self.measuredHostedHeights.removeValue(forKey: id)
                    if let cv = self.collectionView {
                        DispatchQueue.main.async { [weak self, weak cv] in
                            guard let self, let cv else { return }
                            self.refreshHostedCellHeight(id: id, in: cv)
                        }
                    }
                }
            )
        }

        private func configureHostedCell(_ cell: HostedTranscriptCell, entry: TranscriptEntry) {
            let id = entry.id
            let topPad = entry.topInset
            let edge = Theme.Layout.screenEdge
            let host = parent.host
            let model = parent.model
            let size = currentMessageSize
            let toast = currentShowToast
            let openChild = parent.onOpenChild
            let editWaiting = parent.onEditWaiting

            let content: AnyView = {
                switch entry {
                case .loading:
                    return AnyView(HStack { Spacer(); Spinner(); Spacer() }.padding(.top, Theme.Space.s10))
                case .empty:
                    return AnyView(EmptyState(.none, title: "No messages yet").padding(.top, Theme.Space.s16))
                case let .beginning(bot, quiet):
                    return AnyView(BotBeginning(bot: bot, quiet: quiet))
                case let .children(nodes):
                    return AnyView(ChildThreads(nodes: nodes, open: openChild))
                case let .error(text):
                    return AnyView(InlineNotice(text: text))
                case let .waiting(message, hostName, editable):
                    return AnyView(WaitingBubble(message: message, hostName: hostName, editable: editable) { editWaiting(message) })
                case let .item(item):
                    switch item.kind {
                    case let .userBubble(_, _, actor):
                        if let turn = parent.turns.first(where: { $0.id == item.turnId }) {
                            return AnyView(UserBubble(turn: turn, named: actor != nil))
                        }
                        return AnyView(EmptyView())
                    case let .prose(blocks, streaming):
                        return AnyView(
                            SelectableProse(
                                blocks: blocks,
                                leading: MessageText.proseLeading,
                                gap: Theme.Space.s3,
                                color: Theme.text,
                                cached: !streaming
                            )
                            .equatable()
                        )
                    case let .code(language, text):
                        return AnyView(CodeBlock(text: text, language: language))
                    case let .quote(blocks, streaming):
                        return AnyView(QuoteBlockRow(blocks: blocks, streaming: streaming))
                    case let .table(text):
                        return AnyView(
                            ScrollView(.horizontal, showsIndicators: false) {
                                SelectableWords(text: text, role: .meta, mono: true, color: Theme.text)
                            }
                        )
                    case .rule:
                        return AnyView(Hairline())
                    case let .workFold(turn, steps):
                        let binding = foldBinding(id)
                        return AnyView(
                            WorkFold(turn: turn, steps: steps, externalOpen: binding)
                                .environment(\.turnRunning, turn.state == .running)
                        )
                    case let .approval(approval, turnRunning):
                        return AnyView(
                            ApprovalCard(approval: approval)
                                .environment(\.turnRunning, turnRunning)
                        )
                    case let .notice(text):
                        return AnyView(
                            Text(text)
                                .messageFont(.meta)
                                .foregroundStyle(Theme.textTertiary)
                                .frame(maxWidth: .infinity)
                                .multilineTextAlignment(.center)
                        )
                    case let .peerAsked(asked, title):
                        return AnyView(PeerAskedRow(asked: asked, title: title, open: foldBinding(id)) { openChild(asked.threadId) })
                    case let .bot(row, bot, turn, place):
                        return AnyView(BotTranscriptRow(row: row, bot: bot, turn: turn, place: place, open: openChild).id(id))
                    case let .turnEnding(turn, last, queueStopped, agentName, answerText):
                        return AnyView(
                            TurnEndingView(
                                turn: turn,
                                last: last,
                                queueStopped: queueStopped,
                                agentName: agentName,
                                answerText: answerText
                            )
                        )
                    }
                }
            }()

            cell.entryId = id
            cell.resetMeasurement()
            cell.onMeasuredHeight = { [weak self] measuredId, height in
                self?.recordHostedHeight(id: measuredId, height: height)
            }
            cell.contentConfiguration = UIHostingConfiguration {
                content
                    .padding(.top, topPad)
                    .padding(.horizontal, edge)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .environment(model)
                    .environment(host)
                    .environment(\.messageSize, size)
                    .environment(\.showToast, toast)
            }
            .margins(.all, 0)
            // Schedule measurement after UIHostingConfiguration finishes async SwiftUI layout so
            // hosted cells never stay stuck at their initial estimated height.
            DispatchQueue.main.async { [weak cell] in
                cell?.measureAndReport()
            }
        }

        private func refreshHostedCellHeight(id: String, in collectionView: UICollectionView) {
            guard let entry = entriesById[id],
                  let indexPath = dataSource.indexPath(for: id),
                  let cell = collectionView.cellForItem(at: indexPath) as? HostedTranscriptCell
            else { return }
            // Re-apply UIHostingConfiguration so SwiftUI re-renders `WorkFold` with the updated
            // `expandedWorkFolds` state before measuring its new height.
            configureHostedCell(cell, entry: entry)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            collectionView.collectionViewLayout.invalidateLayout()
            collectionView.layoutIfNeeded()
            CATransaction.commit()
            cell.measureAndReport()
        }

        private func recordHostedHeight(id: String, height: CGFloat) {
            let rounded = ceil(height)
            guard rounded > 0 else { return }
            let previous = measuredHostedHeights[id]
            if let previous, abs(previous - rounded) < 1.0 { return }
            guard let cv = collectionView, let indexPath = dataSource.indexPath(for: id) else {
                measuredHostedHeights[id] = rounded
                return
            }

            let oldHeight = previous ?? estimatedSize(for: id, width: cv.bounds.width).height
            let delta = rounded - oldHeight
            let attrs = cv.layoutAttributesForItem(at: indexPath)
            let visibleTop = cv.contentOffset.y + cv.adjustedContentInset.top
            let isAboveViewport = (attrs?.frame.maxY ?? .greatestFiniteMagnitude) <= visibleTop + 1.0

            measuredHostedHeights[id] = rounded

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            cv.collectionViewLayout.invalidateLayout()
            cv.layoutIfNeeded()
            if isAboveViewport, !scrollState.isPinnedToBottom, abs(delta) > 0.5 {
                let minOffsetY = -cv.adjustedContentInset.top
                let nextY = scrollState.compensatedOffsetY(
                    currentOffsetY: Double(cv.contentOffset.y),
                    heightDeltaAboveViewport: Double(delta),
                    minOffsetY: Double(minOffsetY)
                )
                cv.contentOffset.y = CGFloat(nextY)
                lastObservedOffsetY = cv.contentOffset.y
            } else if scrollState.shouldAutoFollow {
                applyBottomOffset(in: cv)
            }
            CATransaction.commit()
        }

        // MARK: exact sizing (UICollectionViewDelegateFlowLayout)

        func collectionView(
            _ collectionView: UICollectionView,
            layout collectionViewLayout: UICollectionViewLayout,
            sizeForItemAt indexPath: IndexPath
        ) -> CGSize {
            let width = max(collectionView.bounds.width, Theme.Size.touch)
            guard let id = dataSource.itemIdentifier(for: indexPath) else {
                return CGSize(width: width, height: Theme.Size.touch)
            }
            return estimatedSize(for: id, width: width)
        }

        private func estimatedSize(for id: String, width: CGFloat) -> CGSize {
            guard let entry = entriesById[id] else {
                return CGSize(width: width, height: Theme.Size.touch)
            }
            let topPad = entry.topInset
            let contentWidth = max(width - Theme.Layout.screenEdge * 2, Theme.Size.touch)

            if case let .item(item) = entry {
                switch item.kind {
                case let .prose(blocks, streaming):
                    let attributed = proseAttributed(blocks: blocks, streaming: streaming)
                    let key = streaming ? nil : MessageWords.proseCacheKey(
                        blocks,
                        leading: MessageText.proseLeading,
                        gap: Theme.Space.s3,
                        color: Theme.text,
                        size: currentMessageSize,
                        dark: currentIsDark
                    )
                    let measured = TextMeasureCache.measure(attributed, width: contentWidth, key: key)
                    let headingPad: CGFloat = Self.startsWithHeading(blocks) ? Theme.Space.s1 : 0
                    let h = max(Theme.Space.s5, measured.height + topPad + headingPad)
                    return CGSize(width: width, height: h)

                case let .userBubble(text, attachments, actor) where !text.isEmpty && attachments.isEmpty && actor == nil:
                    let maxBubbleWidth = max(contentWidth * Theme.Size.bubbleMaxFraction, Theme.Size.touch)
                    let textWidth = max(maxBubbleWidth - Theme.Space.s4 * 2, Theme.Size.touch)
                    let attributed = MessageWords.plain(
                        text,
                        role: .body,
                        mono: false,
                        leading: MessageText.bubbleLeading,
                        color: Theme.text,
                        size: currentMessageSize,
                        dark: currentIsDark
                    )
                    let key = MessageWords.plainCacheKey(
                        text,
                        role: .body,
                        mono: false,
                        leading: MessageText.bubbleLeading,
                        color: Theme.text,
                        size: currentMessageSize,
                        dark: currentIsDark
                    )
                    let measured = TextMeasureCache.measure(attributed, width: textWidth, key: key)
                    let h = max(Theme.Size.touch, measured.height + Theme.Space.s3 * 2 + topPad)
                    return CGSize(width: width, height: h)

                default:
                    if let cached = measuredHostedHeights[id] {
                        return CGSize(width: width, height: cached)
                    }
                    let est = CGFloat(item.estimatedHeight(fontSize: Double(currentMessageSize), contentWidth: Double(contentWidth))) + topPad
                    return CGSize(width: width, height: ceil(est))
                }
            }

            if let cached = measuredHostedHeights[id] {
                return CGSize(width: width, height: cached)
            }
            switch entry {
            case .loading:
                return CGSize(width: width, height: Theme.Size.touch + Theme.Space.s12)
            case .empty:
                let emptyHeight = Theme.Space.s16 * 3
                return CGSize(width: width, height: emptyHeight)
            case .beginning:
                return CGSize(width: width, height: Theme.Space.s16 * 5)
            case .children:
                let childrenHeight = Theme.Space.s16 * 2 + topPad
                return CGSize(width: width, height: childrenHeight)
            case .error:
                return CGSize(width: width, height: Theme.Size.touch + Theme.Space.s4 + topPad)
            case .waiting:
                return CGSize(width: width, height: Theme.Size.touch * 2 + topPad)
            case .item:
                return CGSize(width: width, height: Theme.Size.touch + topPad)
            }
        }

        // MARK: scroll physics & anti-jump delegate

        func handleViewportGeometryChange(widthChanged: Bool) {
            guard let cv = collectionView else { return }
            if widthChanged {
                measuredHostedHeights.removeAll(keepingCapacity: true)
                DispatchQueue.main.async { [weak self, weak cv] in
                    guard let self, let cv else { return }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    cv.collectionViewLayout.invalidateLayout()
                    cv.layoutIfNeeded()
                    if self.scrollState.shouldAutoFollow { self.applyBottomOffset(in: cv) }
                    CATransaction.commit()
                }
            } else if scrollState.shouldAutoFollow {
                // Directly adjust offset without re-entering `layoutIfNeeded()` inside `layoutSubviews()`.
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                applyBottomOffset(in: cv)
                CATransaction.commit()
            }
        }

        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
            lastObservedOffsetY = scrollView.contentOffset.y
            lastScrollTimestamp = CACurrentMediaTime()
            scrollState.userBeganDragging()
            chromeState.beganDragging()
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            let now = CACurrentMediaTime()
            let currentY = scrollView.contentOffset.y
            let deltaY = currentY - lastObservedOffsetY
            let dt = lastScrollTimestamp > 0 ? (now - lastScrollTimestamp) : 0
            let distance = distanceFromBottom(of: scrollView)

            scrollState.didScroll(
                offsetY: Double(currentY),
                previousOffsetY: Double(lastObservedOffsetY),
                distanceFromBottom: Double(distance),
                isDragging: scrollView.isDragging,
                isDecelerating: scrollView.isDecelerating
            )
            chromeState.didScroll(
                deltaY: Double(deltaY),
                dtSeconds: dt,
                isDragging: scrollView.isDragging,
                isDecelerating: scrollView.isDecelerating,
                scrollableRange: Double(scrollableRange(of: scrollView)),
                suppressed: parent.suppressChromeHide
            )
            lastObservedOffsetY = currentY
            lastScrollTimestamp = now
            publishAtBottomIfChanged()
            publishChromeHiddenIfChanged()
        }

        func scrollViewWillEndDragging(
            _ scrollView: UIScrollView,
            withVelocity velocity: CGPoint,
            targetContentOffset: UnsafeMutablePointer<CGPoint>
        ) {
            let willDecelerate = abs(velocity.y) > 0.05
            chromeState.willEndDragging(
                velocityPtPerSec: Double(abs(velocity.y) * 1000.0),
                willDecelerate: willDecelerate,
                scrollableRange: Double(scrollableRange(of: scrollView)),
                suppressed: parent.suppressChromeHide
            )
            publishChromeHiddenIfChanged()
        }

        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
            guard !decelerate else { return }
            scrollState.userEndedScrolling(distanceFromBottom: Double(distanceFromBottom(of: scrollView)))
            chromeState.didEndScrolling()
            publishAtBottomIfChanged()
            publishChromeHiddenIfChanged()
        }

        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
            scrollState.userEndedScrolling(distanceFromBottom: Double(distanceFromBottom(of: scrollView)))
            chromeState.didEndScrolling()
            publishAtBottomIfChanged()
            publishChromeHiddenIfChanged()
        }

        func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
            scrollState.userEndedScrolling(distanceFromBottom: Double(distanceFromBottom(of: scrollView)))
            publishAtBottomIfChanged()
            chromeState.didEndScrolling()
            publishChromeHiddenIfChanged()
        }

        private func execute(_ command: TranscriptScrollCommand, in collectionView: TranscriptUICollectionView) {
            switch command.target {
            case let .bottom(animated):
                scrollState.pinToBottom()
                publishAtBottomIfChanged()
                collectionView.layoutIfNeeded()
                let targetY = maxOffsetY(of: collectionView)
                if animated && !currentReduceMotion {
                    collectionView.setContentOffset(CGPoint(x: 0, y: targetY), animated: true)
                } else {
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    collectionView.contentOffset.y = targetY
                    CATransaction.commit()
                }
                lastObservedOffsetY = targetY

            case let .turn(turnId, animated):
                guard let firstEntry = entries.first(where: { $0.turnId == turnId }),
                      let indexPath = dataSource.indexPath(for: firstEntry.id)
                else { return }
                scrollState.userEndedScrolling(distanceFromBottom: Double(Theme.Space.s16 * 2))
                publishAtBottomIfChanged()
                collectionView.scrollToItem(at: indexPath, at: .top, animated: animated && !currentReduceMotion)
            }
        }

        private func pinOffsetToBottomImmediately(in collectionView: UICollectionView) {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            collectionView.layoutIfNeeded()
            applyBottomOffset(in: collectionView)
            CATransaction.commit()
        }

        private func applyBottomOffset(in collectionView: UICollectionView) {
            let targetY = maxOffsetY(of: collectionView)
            if abs(collectionView.contentOffset.y - targetY) > 0.5 {
                collectionView.contentOffset.y = targetY
                lastObservedOffsetY = targetY
            }
        }

        private func maxOffsetY(of scrollView: UIScrollView) -> CGFloat {
            let minOffsetY = -scrollView.adjustedContentInset.top
            let visibleHeight = scrollView.bounds.height
            return max(minOffsetY, scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - visibleHeight)
        }

        private func distanceFromBottom(of scrollView: UIScrollView) -> CGFloat {
            max(0, maxOffsetY(of: scrollView) - scrollView.contentOffset.y)
        }

        private func scrollableRange(of scrollView: UIScrollView) -> CGFloat {
            let minOffsetY = -scrollView.adjustedContentInset.top
            return max(0, maxOffsetY(of: scrollView) - minOffsetY)
        }

        private func publishAtBottomIfChanged() {
            let next = scrollState.isPinnedToBottom
            guard next != reportedAtBottom else { return }
            reportedAtBottom = next
            let binding = parent.$atBottom
            DispatchQueue.main.async { binding.wrappedValue = next }
        }

        private func publishChromeHiddenIfChanged() {
            let next = chromeState.isHidden
            guard next != reportedChromeHidden else { return }
            reportedChromeHidden = next
            let binding = parent.$chromeHidden
            DispatchQueue.main.async { binding.wrappedValue = next }
        }

        // MARK: helpers

        private func proseAttributed(blocks: [MarkdownBlock], streaming: Bool) -> NSAttributedString {
            MessageWords.prose(
                blocks,
                leading: MessageText.proseLeading,
                gap: Theme.Space.s3,
                color: Theme.text,
                size: currentMessageSize,
                cached: !streaming,
                dark: currentIsDark
            )
        }

        private func topInset(for id: String) -> CGFloat {
            entriesById[id]?.topInset ?? 0
        }

        private static func startsWithHeading(_ blocks: [MarkdownBlock]) -> Bool {
            if case .heading? = blocks.first { return true }
            return false
        }
    }
}

// MARK: - Native UIKit Hot-Path Cells (Zero SwiftUI overhead, instant recycling)

/// Native TextKit 1 prose cell: zero SwiftUI hosting cost, preserves selection across streaming deltas.
private final class ProseCollectionCell: UICollectionViewCell {
    private let textView: UITextView = {
        let v = UITextView(usingTextLayoutManager: false)
        v.isEditable = false
        v.isScrollEnabled = false
        v.backgroundColor = .clear
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.adjustsFontForContentSizeCategory = false
        v.linkTextAttributes = [.foregroundColor: UIColor(Theme.link)]
        v.tintColor = UIColor(Theme.link)
        return v
    }()

    private var topInset: CGFloat = 0
    private var headingPad: CGFloat = 0
    private var lastAttributed: NSAttributedString?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentView.backgroundColor = .clear
        contentView.addSubview(textView)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        lastAttributed = nil
        textView.selectedRange = NSRange(location: 0, length: 0)
    }

    func configure(attributed: NSAttributedString, topInset: CGFloat, startsWithHeading: Bool) {
        self.topInset = topInset
        self.headingPad = startsWithHeading ? Theme.Space.s1 : 0
        if lastAttributed !== attributed && lastAttributed != attributed {
            lastAttributed = attributed
            let selected = textView.selectedRange
            textView.attributedText = attributed
            textView.accessibilityLabel = attributed.string
            if selected.length > 0, NSMaxRange(selected) <= attributed.length {
                textView.selectedRange = selected
            }
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let edge = Theme.Layout.screenEdge
        let top = topInset + headingPad
        let textWidth = max(0, contentView.bounds.width - edge * 2)
        let textHeight = max(0, contentView.bounds.height - top)
        textView.frame = CGRect(x: edge, y: top, width: textWidth, height: textHeight)
    }
}

/// Native UIKit user bubble cell matching `BubbleShape` + `BubbleText` pixel-for-pixel without SwiftUI overhead.
private final class UserBubbleCollectionCell: UICollectionViewCell {
    private let bubbleLayer = CAShapeLayer()
    private let textView: UITextView = {
        let v = UITextView(usingTextLayoutManager: false)
        v.isEditable = false
        v.isScrollEnabled = false
        v.backgroundColor = .clear
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.adjustsFontForContentSizeCategory = false
        v.linkTextAttributes = [.foregroundColor: UIColor(Theme.link)]
        v.tintColor = UIColor(Theme.link)
        return v
    }()

    private var topInset: CGFloat = 0
    private var lastAttributed: NSAttributedString?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentView.backgroundColor = .clear
        contentView.layer.addSublayer(bubbleLayer)
        contentView.addSubview(textView)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        lastAttributed = nil
        textView.selectedRange = NSRange(location: 0, length: 0)
    }

    func configure(attributed: NSAttributedString, topInset: CGFloat) {
        self.topInset = topInset
        if lastAttributed !== attributed && lastAttributed != attributed {
            lastAttributed = attributed
            textView.attributedText = attributed
            textView.accessibilityLabel = attributed.string
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let edge = Theme.Layout.screenEdge
        let availableWidth = max(0, contentView.bounds.width - edge * 2)
        let maxBubbleWidth = availableWidth * Theme.Size.bubbleMaxFraction
        let hPad = Theme.Space.s4
        let vPad = Theme.Space.s3
        let maxTextWidth = max(0, maxBubbleWidth - hPad * 2)
        let unboundedHeight = CGFloat.greatestFiniteMagnitude
        let fit = textView.sizeThatFits(CGSize(width: maxTextWidth, height: unboundedHeight))
        let textW = min(ceil(fit.width), maxTextWidth)
        let textH = ceil(fit.height)
        let bubbleW = textW + hPad * 2
        let bubbleH = textH + vPad * 2
        let bubbleX = contentView.bounds.width - edge - bubbleW
        let bubbleRect = CGRect(x: bubbleX, y: topInset, width: bubbleW, height: bubbleH)

        bubbleLayer.fillColor = UIColor(Theme.bubble).resolvedColor(with: traitCollection).cgColor
        bubbleLayer.path = BubbleShape().path(in: bubbleRect).cgPath
        textView.frame = CGRect(x: bubbleRect.minX + hPad, y: bubbleRect.minY + vPad, width: textW, height: textH)
    }
}

/// Hosted cell for rich/interactive SwiftUI transcript items (`CodeBlock`, `WorkFold`, `ApprovalCard`, `TurnEndingView`, etc.).
private final class HostedTranscriptCell: UICollectionViewCell {
    var entryId: String = ""
    var onMeasuredHeight: ((String, CGFloat) -> Void)?
    private var lastReportedHeight: CGFloat = 0

    override func prepareForReuse() {
        super.prepareForReuse()
        entryId = ""
        lastReportedHeight = 0
    }

    func resetMeasurement() {
        lastReportedHeight = 0
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        measureAndReport()
    }

    func measureAndReport() {
        guard !entryId.isEmpty, contentView.bounds.width > 0 else { return }
        let targetWidth = contentView.bounds.width
        let compressed = UIView.layoutFittingCompressedSize.height
        let fitted = ceil(contentView.systemLayoutSizeFitting(
            CGSize(width: targetWidth, height: compressed),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel
        ).height)
        guard fitted > 0, abs(fitted - lastReportedHeight) >= 1.0 else { return }
        lastReportedHeight = fitted
        let id = entryId
        let report = onMeasuredHeight
        DispatchQueue.main.async { report?(id, fitted) }
    }
}

/// Blockquote row rendered inside a hosted transcript cell, matching `MarkdownView`'s quote styling.
private struct QuoteBlockRow: View {
    let blocks: [MarkdownBlock]
    let streaming: Bool

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            Rectangle().fill(Theme.border).frame(width: Theme.Size.quoteBar)
            VStack(alignment: .leading, spacing: Theme.Space.s1_5) {
                ForEach(Array(MarkdownRun.runs(blocks).enumerated()), id: \.offset) { _, run in
                    switch run {
                    case let .words(wordBlocks):
                        SelectableProse(
                            blocks: wordBlocks,
                            leading: MessageText.proseLeading,
                            gap: Theme.Space.s3,
                            color: Theme.textMuted,
                            cached: !streaming
                        )
                        .equatable()
                    case let .alone(.code(language, text)):
                        CodeBlock(text: text, language: language)
                    case let .alone(.table(text)):
                        ScrollView(.horizontal, showsIndicators: false) {
                            SelectableWords(text: text, role: .meta, mono: true, color: Theme.textMuted)
                        }
                    case let .alone(.quote(inner)):
                        QuoteBlockRow(blocks: inner, streaming: streaming)
                    case .alone:
                        Hairline()
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
