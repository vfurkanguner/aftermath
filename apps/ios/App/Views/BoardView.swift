import AftermathDesign
import AftermathKit
import SwiftUI

/// A project's board (spec §7.3): the title with the project and the plus, the lanes as pills and the
/// lane's cards; tapping a card opens its thread. The plus adds a card to Backlog or To do (spec
/// §12); cards are started and moved on the Mac.
struct BoardView: View {
    let host: HostModel
    @Environment(AppModel.self) private var app
    @State private var projectId: String?
    @State private var model: BoardModel?
    @State private var column: BoardColumn?
    /// The lane to show once the project changes (a card shown from its thread).
    @State private var coming: BoardColumn?
    @State private var addingCard = false
    /// When the board's cards arrived: only those rise in.
    @State private var riseStart: Date?

    /// `place`: where this Mac's board was left, so switching tabs and back keeps it.
    init(host: HostModel, place: BoardPlace? = nil) {
        self.host = host
        _projectId = State(initialValue: place?.projectId)
        _column = State(initialValue: place?.column)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                    .padding(Theme.Space.s4)
            }
            if let board = model?.board, !board.hasNoCards {
                ColumnPicker(board: board, selected: column ?? board.suggestedColumn) { column = $0 }
                    .padding(.vertical, Theme.Space.s2)
                Lanes(host: host, board: board, shown: column ?? board.suggestedColumn) { column = $0 }
            } else {
                ScrollView {
                    if model?.board != nil {
                        EmptyState(.shapes, title: "No cards yet") {
                            if canAddCard {
                                EmptyStateActions(primary: "Add a card", primaryIdentifier: "board-add-card", onPrimary: { addingCard = true })
                            }
                        }
                        .accessibilityIdentifier("board-empty")
                        .padding(.top, Theme.Space.s8)
                    } else if host.updateNeeded == nil {
                        VStack(spacing: Theme.Space.s3) {
                            if model?.error == nil, host.isConnected || host.state == .connecting { Spinner() }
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
        .onAppear {
            take()
            follow()
        }
        .onChange(of: app.boardPlaces[host.id]) { take() }
        .onChange(of: host.projects.map(\.id)) { follow() }
        .onChange(of: projectId) {
            let lane = coming
            coming = nil
            column = lane
            follow()
            app.boardPlaces[host.id] = BoardPlace(projectId: projectId, column: lane)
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

    /// "Board", the project and the plus. The project's menu also lists the board's goals with how
    /// far along each is (goals are planned and opened on the Mac).
    private var header: some View {
        ScreenHeader("Board") {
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
            if canAddCard {
                CircleButton(.add, label: "New card", filled: true, side: Theme.Size.chip) { addingCard = true }
                    .accessibilityIdentifier("new-card-button")
            }
        }
    }

    private var projectName: String? {
        host.projects.first { $0.id == projectId }?.name
    }

    /// A place picked elsewhere ("Show on the board") while this board is alive.
    private func take() {
        guard let place = app.boardPlaces[host.id], let project = place.projectId else { return }
        if project != projectId {
            coming = place.column
            projectId = project
        } else if column != place.column {
            column = place.column
        }
    }

    private func remember() {
        app.boardPlaces[host.id] = BoardPlace(projectId: projectId, column: column)
    }

    /// Follows the chosen project's board (the first project until one is chosen).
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

/// The lanes as pills with their counts, scrolling sideways; the chosen one is white.
struct ColumnPicker: View {
    let board: BoardSnapshot
    let selected: BoardColumn
    let pick: (BoardColumn) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Theme.Space.s2) {
                    ForEach(BoardColumn.allCases) { col in
                        lane(col).id(col)
                    }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
            }
            .onAppear { proxy.scrollTo(selected, anchor: .center) }
            .onChange(of: selected) { _, col in
                withThemeAnimation(reduceMotion: reduceMotion) { proxy.scrollTo(col, anchor: .center) }
            }
        }
    }

    private func lane(_ col: BoardColumn) -> some View {
        let count = board.cards(in: col).count
        let attention = board.attentionCount(in: col)
        let on = col == selected
        return Button {
            pick(col)
        } label: {
            Chip(text: col.laneLabel, on: on, count: count)
                .frame(minHeight: Theme.Size.touch)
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

/// The lanes side by side, a page each: a swipe left or right goes to the next one, and the switcher
/// above follows; a lane picked there slides in.
private struct Lanes: View {
    let host: HostModel
    let board: BoardSnapshot
    let shown: BoardColumn
    let show: (BoardColumn) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GeometryReader { geo in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    // By the lane itself: `scrollPosition` finds and reports it by this id.
                    ForEach(BoardColumn.allCases, id: \.self) { col in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                CardList(host: host, cards: board.cards(in: col), column: col)
                            }
                        }
                        .scrollIndicators(.hidden)
                        .contentMargins(.bottom, geo.safeAreaInsets.bottom, for: .scrollContent)
                        .containerRelativeFrame(.horizontal)
                        .accessibilityHidden(col != shown)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: Binding(get: { shown }, set: { if let col = $0, col != shown { show(col) } }))
            .scrollIndicators(.hidden)
            .ignoresSafeArea(.container, edges: .bottom)
            .themeAnimation(value: shown)
        }
    }
}

struct CardList: View {
    let host: HostModel
    let cards: [BoardCard]
    let column: BoardColumn

    var body: some View {
        if cards.isEmpty {
            EmptyState(.shape(.queued), title: "Nothing in \(column.laneLabel)")
                .frame(maxWidth: .infinity)
                .padding(.top, Theme.Space.s8)
        } else {
            // The rows go straight into the lane's lazy stack: a lazy stack nested in it was one
            // row to the outer stack, so it was laid out and dropped as a whole while scrolling.
            ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                Group {
                    if let threadId = card.threadId {
                        NavigationLink {
                            ThreadScreen(host: host, threadId: threadId, cardKey: card.key)
                                .hidesTabBar()
                        } label: {
                            CardRow(card: card, agent: host.thread(threadId)?.agent)
                        }
                        .buttonStyle(.plain)
                    } else {
                        CardRow(card: card)
                    }
                }
                .accessibilityIdentifier("card-\(card.id)")
                .riseIn(index)
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.top, index == 0 ? Theme.Space.s1 : Theme.Layout.cardGap)
                .padding(.bottom, card.id == cards.last?.id ? Theme.Space.s4 : 0)
            }
        }
    }
}

/// A board card: its title and whose it is, how it goes, and "Review" when it waits for you (the
/// card opens its thread wherever it is tapped).
struct CardRow: View {
    let card: BoardCard
    var agent: String?

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    Text(card.title.isEmpty ? "Untitled card" : card.title)
                        .font(Theme.Typeface.rowTitle)
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let agent { AgentLogo(agent: agent) }
                }
                if let words {
                    HStack(spacing: Theme.Space.s2) {
                        StateShape(state, size: Theme.Size.pillShape)
                        Text(words).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).lineLimit(1)
                    }
                    .accessibilityIdentifier("card-badge")
                }
                if state == .needsYou, card.threadId != nil {
                    Text("Review")
                        .font(Theme.Typeface.callout.weight(.bold))
                        .foregroundStyle(Theme.onAction)
                        .padding(.horizontal, Theme.Space.s4)
                        .frame(minHeight: Theme.Size.buttonSmall)
                        .background(Capsule().fill(Theme.action))
                        .padding(.top, Theme.Space.s2)
                        .accessibilityHidden(true)
                }
            }
        }
        .contentShape(CardShape())
        .accessibilityElement(children: .combine)
        .accessibilityValue(card.key ?? "")
    }

    private var state: WorkState {
        guard let badge = card.badge else { return .queued }
        if badge == .queued { return .queued }
        switch badge.tone {
        case .live: return .working
        case .needsYou: return .needsYou
        case .failed: return .failed
        }
    }

    private var words: String? {
        guard let badge = card.badge, let text = card.badgeText else { return nil }
        if badge == .needsApproval { return "Needs you" }
        let plain = text.replacingOccurrences(of: "…", with: "")
        if state == .working, let p = card.progress, p.total > 0 { return "\(plain), step \(min(p.done + 1, p.total)) of \(p.total)" }
        return plain
    }
}

/// The Board tab: the chosen Mac's board, or, with no Mac yet, a word on where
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
                        EmptyState(.mac(.display, asleep: true), title: "No Mac yet")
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
