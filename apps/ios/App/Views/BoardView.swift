import AftermathDesign
import AftermathKit
import SwiftUI

/// A project's board (spec §7.3): a column picker, the column's cards with their attention flags as
/// badges; tapping a card opens its thread. "+" adds a card to Backlog or To do (spec §12); cards are
/// started and moved on the Mac.
struct BoardView: View {
    let host: HostModel
    @State private var projectId: String?
    @State private var model: BoardModel?
    @State private var column: BoardColumn?
    @State private var addingCard = false

    init(host: HostModel, projectId: String? = nil) {
        self.host = host
        _projectId = State(initialValue: projectId)
    }

    var body: some View {
        // Calm redesign 2: the header scrolls away; the goals and the column picker stay pinned.
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                header
                if let check = host.updateNeeded {
                    UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                        .padding(Theme.Space.s4)
                }
                if let board = model?.board {
                    let shown = column ?? board.suggestedColumn
                    Section {
                        CardList(host: host, board: board, cards: board.cards(in: shown), column: shown)
                    } header: {
                        VStack(spacing: 0) {
                            if !board.goals.isEmpty { GoalsHeader(goals: board.goals) }
                            ColumnPicker(board: board, selected: shown) { column = $0 }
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
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .themedScreen()
        .sheet(isPresented: $addingCard) {
            if let projectId {
                NewCardSheet(host: host, projectId: projectId, column: shownColumn.flatMap { NewCardColumn(rawValue: $0.rawValue) }) { card in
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
        }
        .onDisappear {
            model?.stop()
            model = nil
        }
    }

    /// "Board / 7 open cards", the "Card" pill (a new card), and the project picker with the Mac's name.
    private var header: some View {
        ScreenHeader("Board", detail: model?.board.map(\.openCount).map { "\($0) open \($0 == 1 ? "card" : "cards")" }) {
            if host.offersNewChat, projectId != nil {
                HeaderPill("Card", icon: .add) { addingCard = true }
                    .accessibilityIdentifier("new-card-button")
            }
        } below: {
            if !host.projects.isEmpty {
                HeaderPicker(projectName ?? "Project", note: host.name, choosable: host.projects.count > 1, identifier: "board-project-picker") {
                    Picker("Project", selection: Binding(get: { projectId ?? "" }, set: { projectId = $0 })) {
                        ForEach(host.projects) { p in Text(p.name).tag(p.id) }
                    }
                }
            }
        }
    }

    private var shownColumn: BoardColumn? { column ?? model?.board?.suggestedColumn }

    private var projectName: String? {
        host.projects.first { $0.id == projectId }?.name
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

/// The columns as chips: each with its icon and card count, and a badge for the cards that need the
/// owner.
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
                        chip(col).id(col)
                    }
                }
                .padding(.horizontal, Theme.Space.s4)
                .padding(.vertical, Theme.Space.s2)
            }
            .onAppear { proxy.scrollTo(selected, anchor: .center) }
            .onChange(of: selected) { _, col in
                withThemeAnimation(reduceMotion: reduceMotion) { proxy.scrollTo(col, anchor: .center) }
            }
        }
        .background(Theme.bg)
        .overlay(alignment: .bottom) { Hairline() }
    }

    private func chip(_ col: BoardColumn) -> some View {
        let count = board.cards(in: col).count
        let attention = board.attentionCount(in: col)
        let on = col == selected
        return Button { pick(col) } label: {
            HStack(spacing: Theme.Space.s1) {
                Chip(text: col.label, icon: col.icon, on: on, count: count)
                if attention > 0 {
                    StatusBadge(text: "\(attention)", tone: .warning, icon: .warning)
                        .accessibilityLabel("\(attention) need you")
                }
            }
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: on)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("board-column-\(col.rawValue)")
    }
}

extension BoardColumn {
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

/// Goals 2: the board's goals over its columns, each with its progress ("3/5"). Goals are planned
/// and opened on the Mac; here they say how far along they are.
struct GoalsHeader: View {
    let goals: [BoardCard]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Theme.Space.s2) {
                ForEach(goals) { goal in
                    let progress = goal.progress ?? GoalProgress(done: 0, total: 0)
                    HStack(spacing: Theme.Space.s1) {
                        Icon(.goal, size: .sm).foregroundStyle(Theme.textMuted)
                        Text(goal.title).lineLimit(1).foregroundStyle(Theme.text)
                        Text(progress.text).monospacedDigit().foregroundStyle(Theme.textMuted)
                    }
                    .font(Theme.Typeface.sm)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("Goal \(goal.title), \(progress.done) of \(progress.total) cards done")
                    .accessibilityIdentifier("board-goal-\(goal.id)")
                }
            }
            .padding(.horizontal, Theme.Space.s4)
            .padding(.top, Theme.Space.s2)
        }
        .background(Theme.bg)
        .accessibilityIdentifier("board-goals")
    }
}

struct CardList: View {
    let host: HostModel
    let board: BoardSnapshot
    let cards: [BoardCard]
    let column: BoardColumn

    var body: some View {
        // Inside the board's own scroll (Calm redesign 2), under the pinned column picker.
        if cards.isEmpty {
            EmptyState(icon: column.icon, title: "Nothing in \(column.label)")
                .frame(maxWidth: .infinity)
                .padding(.top, Theme.Space.s8)
        } else {
            Group {
                LazyVStack(spacing: Theme.Space.s2) {
                    ForEach(cards) { card in
                        if let threadId = card.threadId {
                            NavigationLink {
                                ThreadScreen(host: host, threadId: threadId, cardKey: card.key)
                                    .hidesTabBar()
                            } label: {
                                CardRow(card: card, goalTitle: board.goal(of: card)?.title)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("card-\(card.id)")
                        } else {
                            CardRow(card: card, goalTitle: board.goal(of: card)?.title)
                                .accessibilityIdentifier("card-\(card.id)")
                        }
                    }
                }
                .padding(Theme.Space.s4)
            }
        }
    }
}

/// A board card as the desktop's (UI 7): the title, two lines at most, and one status line (the
/// run state in a few words, then the meta).
struct CardRow: View {
    let card: BoardCard
    /// Goals 2: the card's goal, a small chip on its meta line (nil: no goal).
    var goalTitle: String?

    var body: some View {
        Card(tone: card.badge?.tone == .failed ? .danger : nil, inset: Theme.Space.s3) {
            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                    if let key = card.key {
                        Text(key)
                            .font(Theme.Typeface.monoSmall)
                            .foregroundStyle(Theme.textMuted)
                            .lineLimit(1)
                            .accessibilityIdentifier("card-key")
                    }
                    Text(card.title.isEmpty ? "Untitled card" : card.title)
                        .font(Theme.Typeface.body)
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                }
                HStack(spacing: Theme.Space.s3) {
                    if let text = card.badgeText, let badge = card.badge {
                        BadgeChip(text: text, tone: badge.tone)
                    }
                    if card.threadId == nil {
                        meta(.chat, "No thread yet")
                    }
                    if let goalTitle {
                        meta(.goal, goalTitle)
                            .accessibilityLabel("Goal: \(goalTitle)")
                            .accessibilityIdentifier("card-goal-chip")
                    }
                    if let by = card.createdBy {
                        meta(.account, by)
                    } else if let account = card.createdByAccount {
                        meta(.account, "by \(account.name)")
                            .accessibilityIdentifier("card-created-by-account")
                    }
                    Spacer(minLength: 0)
                    if card.threadId != nil {
                        Icon(.chevronRight, size: .sm).foregroundStyle(Theme.textMuted)
                    }
                }
            }
        }
    }

    private func meta(_ icon: IconName, _ text: String) -> some View {
        HStack(spacing: Theme.Space.s1) {
            Icon(icon, size: .sm)
            Text(text).lineLimit(1)
        }
        .font(Theme.Typeface.sm)
        .foregroundStyle(Theme.textMuted)
    }
}

/// A card's run state: a lamp (a spinner while live) and its words in the tone's colour.
struct BadgeChip: View {
    let text: String
    let tone: BadgeTone

    var body: some View {
        HStack(spacing: Theme.Space.s1) {
            switch tone {
            case .live: Spinner(tone: .running)
            case .needsYou: Icon(.warning, size: .sm, weight: .fill)
            case .failed: Icon(.failed, size: .sm, weight: .fill)
            }
            Text(text).lineLimit(1)
        }
        .font(Theme.Typeface.sm.weight(.medium))
        .foregroundStyle(Theme.status(tone.status).fg)
        .accessibilityElement(children: .combine)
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
                BoardView(host: host).id(host.id)
            } else {
                ScrollView {
                    VStack(spacing: 0) {
                        ScreenHeader("Board")
                        EmptyState(illustration: .machines, title: "No Mac yet", message: "Add a Mac running Aftermath to see its boards here.")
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
    /// Cards not done yet (the Board header's "7 open cards"); goals and archived cards aside.
    var openCount: Int {
        cards.filter { !$0.isGoal && !$0.isArchived && $0.column != BoardColumn.done.rawValue }.count
    }
}
