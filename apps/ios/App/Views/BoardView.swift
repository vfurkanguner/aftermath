import AftermathDesign
import AftermathKit
import SwiftUI

/// A project's board (spec §7.3, Calm v2 card 6): the title with its "Card" pill, the project pill,
/// the lanes as one segmented well and the lane's cards; tapping a card opens its thread. "Card" adds
/// a card to Backlog or To do (spec §12); cards are started and moved on the Mac.
struct BoardView: View {
    let host: HostModel
    @Environment(AppModel.self) private var app
    @State private var projectId: String?
    @State private var model: BoardModel?
    @State private var column: BoardColumn?
    @State private var addingCard = false
    /// When the shown cards arrived (the board loaded, a lane picked): only those rise in.
    @State private var riseStart: Date?

    /// `place`: where this Mac's board was left, so switching tabs and back keeps it.
    init(host: HostModel, place: BoardPlace? = nil) {
        self.host = host
        _projectId = State(initialValue: place?.projectId)
        _column = State(initialValue: place?.column)
    }

    var body: some View {
        // The header scrolls away; the lane switcher stays pinned.
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                header
                if let check = host.updateNeeded {
                    UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                        .padding(Theme.Space.s4)
                }
                if let board = model?.board {
                    if board.hasNoCards {
                        EmptyState(.board, title: "No cards yet") {
                            if canAddCard {
                                EmptyStateActions(primary: "Add a card", primaryIdentifier: "board-add-card", onPrimary: { addingCard = true })
                            }
                        }
                        .accessibilityIdentifier("board-empty")
                        .padding(.top, Theme.Space.s8)
                    } else {
                        let shown = column ?? board.suggestedColumn
                        Section {
                            CardList(host: host, cards: board.cards(in: shown), column: shown)
                        } header: {
                            ColumnPicker(board: board, selected: shown) {
                                riseStart = Date()
                                column = $0
                            }
                                .padding(.horizontal, Theme.Layout.screenEdge)
                                .padding(.top, Theme.Space.s1)
                                .padding(.bottom, Theme.Space.s3)
                                .background(Theme.bg)
                                .overlay(alignment: .bottom) { Hairline() }
                        }
                    }
                } else if host.updateNeeded == nil {
                    VStack(spacing: Theme.Space.s3) {
                        if model?.error == nil, host.isConnected || host.state == .connecting { Spinner(tone: .running) }
                        Text(model?.error ?? (host.projects.isEmpty && host.isConnected ? "No projects on \(host.name)." : host.stateText))
                            .font(Theme.Typeface.md)
                            .foregroundStyle(Theme.textMuted)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("board-state")
                    }
                    .frame(maxWidth: .infinity)
                    .padding(Theme.Space.s4)
                    .padding(.top, Theme.Space.s8)
                }
            }
        }
        .riseInScope(since: riseStart)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .themedScreen()
        .sheet(isPresented: $addingCard) {
            if let projectId {
                NewCardSheet(host: host, projectId: projectId) { card in
                    // The new card's column shows, so it is seen landing.
                    column = card.columnKind
                }
            }
        }
        .onAppear { follow() }
        .onChange(of: host.projects.map(\.id)) { follow() }
        .onChange(of: projectId) {
            column = nil
            follow()
            remember()
        }
        .onChange(of: column) { remember() }
        // The board's first cards rise in; set after they are made, so later rows show at once.
        .onChange(of: model?.board != nil) { _, loaded in riseStart = loaded ? Date() : nil }
        .onDisappear {
            model?.stop()
            model = nil
        }
    }

    private var canAddCard: Bool { host.offersNewChat && projectId != nil }

    /// "Board", the "Card" pill (a new card) and the project pill. The pill's menu also lists the
    /// board's goals with how far along each is (goals are planned and opened on the Mac).
    private var header: some View {
        ScreenHeader("Board") {
            if canAddCard {
                HeaderPill("Card", icon: .add) { addingCard = true }
                    .accessibilityIdentifier("new-card-button")
            }
        } below: {
            if !host.projects.isEmpty {
                let goals = model?.board?.goals ?? []
                HeaderPicker(projectName ?? "Project", choosable: host.projects.count > 1 || !goals.isEmpty, identifier: "board-project-picker") {
                    if host.projects.count > 1 {
                        Picker("Project", selection: Binding(get: { projectId ?? "" }, set: { projectId = $0 })) {
                            ForEach(host.projects) { p in Text(p.name).tag(p.id) }
                        }
                    }
                    if !goals.isEmpty {
                        Section("Goals") {
                            ForEach(goals) { goal in
                                let progress = goal.progress ?? GoalProgress(done: 0, total: 0)
                                Text("\(goal.title)  \(progress.text)")
                                    .accessibilityLabel("Goal \(goal.title), \(progress.done) of \(progress.total) cards done")
                                    .accessibilityIdentifier("board-goal-\(goal.id)")
                            }
                        }
                    }
                }
            }
        }
    }

    private var projectName: String? {
        host.projects.first { $0.id == projectId }?.name
    }

    /// Follows the chosen project's board (the first project until one is chosen).
    private func remember() {
        app.boardPlaces[host.id] = BoardPlace(projectId: projectId, column: column)
    }

    private func follow() {
        if projectId == nil || !host.projects.contains(where: { $0.id == projectId }) {
            guard let first = host.projects.first?.id else { return }
            if projectId != first { projectId = first; return } // `onChange(of: projectId)` follows it
        }
        guard let projectId, model?.projectId != projectId else { return }
        model?.stop()
        let m = BoardModel(host: host, projectId: projectId)
        m.start()
        model = m
    }
}

/// The lanes as one segmented control in a glass well ("Backlog 4 · To do 3 · In progress 3 …"),
/// scrolling sideways when it doesn't fit; the chosen lane is the selected tile.
struct ColumnPicker: View {
    let board: BoardSnapshot
    let selected: BoardColumn
    let pick: (BoardColumn) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var well: RoundedRectangle { RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous) }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    ForEach(BoardColumn.allCases) { col in
                        segment(col).id(col)
                    }
                }
                .padding(Theme.Size.segmentInset)
            }
            .clipShape(well)
            .calmWell(in: well)
            .onAppear { proxy.scrollTo(selected, anchor: .center) }
            .onChange(of: selected) { _, col in
                withThemeAnimation(reduceMotion: reduceMotion) { proxy.scrollTo(col, anchor: .center) }
            }
        }
    }

    private func segment(_ col: BoardColumn) -> some View {
        let count = board.cards(in: col).count
        let attention = board.attentionCount(in: col)
        let on = col == selected
        return Button {
            withThemeAnimation(Theme.Motion.ease(), reduceMotion: reduceMotion) { pick(col) }
        } label: {
            HStack(spacing: Theme.Space.s1_5) {
                Text(col.laneLabel)
                    .foregroundStyle(on ? Theme.text : Theme.textSecondary)
                Text("\(count)")
                    .monospacedDigit()
                    .foregroundStyle(Theme.textTertiary)
            }
            .font(Theme.Typeface.body.weight(.medium))
            .lineLimit(1)
            .padding(.horizontal, Theme.Space.s4)
            .frame(minHeight: Theme.Size.buttonSmall)
            .background {
                if on { Color.clear.calmSelectedTile(in: RoundedRectangle(cornerRadius: Theme.Radius.segment, style: .continuous)) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(col.label), \(count) \(count == 1 ? "card" : "cards")" + (attention > 0 ? ", \(attention) need you" : ""))
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("board-column-\(col.rawValue)")
    }
}

extension BoardColumn {
    /// The lane's short name on the phone's switcher ("Review", "Test").
    var laneLabel: String {
        switch self {
        case .review: return "Review"
        case .test: return "Test"
        default: return label
        }
    }

    /// The column's icon (the desktop's column icons).
    var icon: IconName {
        switch self {
        case .backlog: return .backlog
        case .todo: return .todo
        case .inProgress: return .inProgress
        case .review: return .review
        case .test: return .test
        case .merge: return .merge
        case .done: return .done
        }
    }
}

struct CardList: View {
    let host: HostModel
    let cards: [BoardCard]
    let column: BoardColumn

    var body: some View {
        // Inside the board's own scroll, under the pinned lane switcher.
        if cards.isEmpty {
            EmptyState(icon: column.icon, title: "Nothing in \(column.laneLabel)")
                .frame(maxWidth: .infinity)
                .padding(.top, Theme.Space.s8)
        } else {
            // The rows go straight into the board's lazy stack: a lazy stack nested in it was one
            // row to the outer stack, so it was laid out and dropped as a whole while scrolling.
            ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                Group {
                    if let threadId = card.threadId {
                        NavigationLink {
                            ThreadScreen(host: host, threadId: threadId, cardKey: card.key)
                                .hidesTabBar()
                        } label: {
                            CardRow(card: card)
                        }
                        .buttonStyle(.plain)
                    } else {
                        CardRow(card: card)
                    }
                }
                .accessibilityIdentifier("card-\(card.id)")
                .riseIn(index)
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.top, index == 0 ? Theme.Space.s5 : Theme.Layout.cardGap)
                .padding(.bottom, index == cards.count - 1 ? Theme.Space.s4 : 0)
            }
        }
    }
}

/// A board card (Calm v2): a raised card with the title in 16/500 (two lines at most), a chevron when
/// it opens a thread, and its one state pill under it.
struct CardRow: View {
    let card: BoardCard

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: Theme.Space.s3) {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    Text(card.title.isEmpty ? "Untitled card" : card.title)
                        .font(Theme.Typeface.rowTitle)
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if card.threadId != nil {
                        Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                    }
                }
                if let text = card.badgeText, let badge = card.badge {
                    BadgeChip(text: text, tone: badge.tone)
                }
                // The horizon line, only for running work the host reports a progress for.
                if card.badge?.tone == .live, let progress = card.progress, progress.total > 0 {
                    HorizonProgress(value: Double(progress.done) / Double(progress.total), on: Theme.Chrome.raisedBottom)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(card.key ?? "")
    }
}

/// A card's run state as the Calm StatePill: neutral with a breathing dot while live, the needs-you
/// pill, a danger dot and label for failures.
struct BadgeChip: View {
    let text: String
    let tone: BadgeTone

    var body: some View {
        StatusBadge(text: text, tone: tone.status, live: tone == .live)
            .accessibilityIdentifier("card-badge")
    }
}

extension BadgeTone {
    var status: StatusTone {
        switch self {
        case .live: return .running
        case .needsYou: return .warning
        case .failed: return .danger
        }
    }
}

/// The Board tab (Calm redesign 2): the chosen Mac's board, or, with no Mac yet, a word on where
/// one comes from.
struct BoardTab: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if let host = model.chosenHost {
                BoardView(host: host, place: model.boardPlaces[host.id]).id(host.id)
            } else {
                ScrollView {
                    VStack(spacing: 0) {
                        ScreenHeader("Board")
                        EmptyState(.macs, title: "No Mac yet")
                            .padding(.top, Theme.Space.s8)
                    }
                }
                .themedScreen()
            }
        }
        .navigationTitle("Board")
        .tabRoot()
    }
}

extension BoardSnapshot {
    /// No card in any lane (goals aside): the board's empty state instead of its lanes.
    var hasNoCards: Bool { !cards.contains { !$0.isGoal } }
}
