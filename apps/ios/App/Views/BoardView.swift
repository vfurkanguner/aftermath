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
        VStack(spacing: 0) {
            if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                    .padding()
            }
            if let board = model?.board {
                let shown = column ?? board.suggestedColumn
                ColumnPicker(board: board, selected: shown) { column = $0 }
                CardList(host: host, cards: board.cards(in: shown), column: shown)
            } else if host.updateNeeded == nil {
                Spacer()
                VStack(spacing: 12) {
                    if model?.error == nil, host.isConnected || host.state == .connecting { ProgressView() }
                    Text(model?.error ?? (host.projects.isEmpty && host.isConnected ? "No projects on \(host.name)." : host.stateText))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("board-state")
                }
                .padding()
                Spacer()
            } else {
                Spacer()
            }
        }
        .navigationTitle(projectName ?? "Board")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if host.offersNewChat, projectId != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { addingCard = true } label: { Label("New card", systemImage: "plus") }
                        .accessibilityIdentifier("new-card-button")
                }
            }
            if host.projects.count > 1 {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Picker("Project", selection: Binding(get: { projectId ?? "" }, set: { projectId = $0 })) {
                            ForEach(host.projects) { p in Text(p.name).tag(p.id) }
                        }
                    } label: {
                        Label("Project", systemImage: "folder")
                    }
                    .accessibilityIdentifier("board-project-picker")
                }
            }
        }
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

/// The columns as chips: each with its card count, and a badge for the cards that need the owner.
struct ColumnPicker: View {
    let board: BoardSnapshot
    let selected: BoardColumn
    let pick: (BoardColumn) -> Void

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(BoardColumn.allCases) { col in
                        chip(col).id(col)
                    }
                }
                .padding(.horizontal)
                .padding(.vertical, 8)
            }
            .onAppear { proxy.scrollTo(selected, anchor: .center) }
        }
        .background(.bar)
    }

    private func chip(_ col: BoardColumn) -> some View {
        let count = board.cards(in: col).count
        let attention = board.attentionCount(in: col)
        let on = col == selected
        return Button { pick(col) } label: {
            HStack(spacing: 6) {
                Text(col.label)
                Text("\(count)").foregroundStyle(on ? .white.opacity(0.8) : .secondary)
                if attention > 0 {
                    Text("\(attention)")
                        .font(.caption2.bold())
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(.orange))
                        .accessibilityLabel("\(attention) need you")
                }
            }
            .font(.subheadline)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .foregroundStyle(on ? Color.white : Color.primary)
            .background(Capsule().fill(on ? Color.accentColor : Color(.secondarySystemFill)))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("board-column-\(col.rawValue)")
    }
}

struct CardList: View {
    let host: HostModel
    let cards: [BoardCard]
    let column: BoardColumn

    var body: some View {
        if cards.isEmpty {
            ContentUnavailableView("Nothing in \(column.label)", systemImage: "rectangle.stack")
                .frame(maxHeight: .infinity)
        } else {
            List(cards) { card in
                if let threadId = card.threadId {
                    NavigationLink {
                        ThreadScreen(host: host, threadId: threadId)
                    } label: {
                        CardRow(card: card)
                    }
                    .accessibilityIdentifier("card-\(card.id)")
                } else {
                    CardRow(card: card)
                        .accessibilityIdentifier("card-\(card.id)")
                }
            }
            .listStyle(.plain)
        }
    }
}

struct CardRow: View {
    let card: BoardCard

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(card.title.isEmpty ? "Untitled card" : card.title)
                .lineLimit(3)
            HStack(spacing: 8) {
                if let text = card.badgeText, let badge = card.badge {
                    BadgeChip(text: text, tone: badge.tone)
                }
                if card.threadId == nil {
                    Text("No thread yet").font(.caption).foregroundStyle(.tertiary)
                }
                if let by = card.createdBy {
                    Text("by \(by)").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

struct BadgeChip: View {
    let text: String
    let tone: BadgeTone

    var body: some View {
        HStack(spacing: 4) {
            switch tone {
            case .live: ProgressView().controlSize(.mini)
            case .needsYou: Image(systemName: "exclamationmark.circle.fill")
            case .failed: Image(systemName: "xmark.octagon.fill")
            }
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(color)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(color.opacity(0.14)))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("card-badge")
    }

    private var color: Color {
        switch tone {
        case .live: return .blue
        case .needsYou: return .orange
        case .failed: return .red
        }
    }
}
