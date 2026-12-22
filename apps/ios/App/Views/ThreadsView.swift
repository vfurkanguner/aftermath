import AftermathDesign
import AftermathKit
import SwiftUI

/// The Chats tab (Calm v2): the chosen Mac's chats, or, with no Mac yet, a way to pair one.
struct ChatsTab: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if let host = model.chosenHost {
                ThreadsView(host: host).id(host.id)
            } else {
                ScrollView {
                    VStack(spacing: 0) {
                        ScreenHeader("Chats")
                        EmptyState(.macs, title: "No Macs yet") {
                            EmptyStateActions(primary: "Pair a Mac", primaryIdentifier: "chats-add-mac", onPrimary: { model.addMac() })
                        }
                    }
                }
                .themedScreen()
            }
        }
        .navigationTitle("Chats")
        .tabRoot()
    }
}

/// A host's chats (Calm v2, `iOS-Chats`): "Chats" with the "New" pill, the Mac picker, a search
/// well and All / Needs you / Running filters, then one flat list across projects (needs-you
/// first, then newest). Search and filters work on the loaded list.
struct ThreadsView: View {
    let host: HostModel
    @Environment(AppModel.self) private var model
    /// The new-chat sheet, open for a project (nil: it asks for one).
    @State private var newChat: NewChatTarget?
    @State private var opened: OpenedThread?
    @State private var query = ""
    @State private var filter: ChatFilter = .all
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                content
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .scrollDismissesKeyboard(.interactively)
        .themedScreen()
        .sheet(item: $newChat) { target in
            NewChatSheet(hosts: [host], host: host, projectId: target.projectId) { opened = $0 }
        }
        .navigationDestination(item: $opened) { o in
            ThreadScreen(host: host, threadId: o.threadId, unsent: o.unsent, unsentError: o.unsentError)
                .hidesTabBar()
        }
        .safeAreaInset(edge: .bottom) {
            if host.workspace != nil, !host.isConnected {
                StatusBadge(text: host.stateText, tone: host.stateTone, icon: host.stateIcon, live: host.state == .connecting, quiet: true)
                    .padding(Theme.Space.s2)
            }
        }
        .refreshable { host.reconnect() }
    }

    /// "Chats" with the "New" pill, and the Mac picker under it.
    private var header: some View {
        ScreenHeader("Chats") {
            if host.offersNewChat {
                // One project: that one; several: the sheet asks first.
                HeaderPill("New", icon: .add) { startChat() }
                    .accessibilityIdentifier("new-chat-button")
            }
        } below: {
            HeaderPicker(host.name, choosable: model.hosts.count > 1, identifier: "chats-mac-picker") {
                Picker("Mac", selection: Binding(get: { host.id }, set: { model.chosenHostId = $0 })) {
                    ForEach(model.hosts) { h in Text(h.name).tag(h.id) }
                }
            }
        }
    }

    @ViewBuilder private var content: some View {
        if host.workspace != nil {
            let all = host.chatItems
            if all.isEmpty {
                EmptyState(.chats, title: "No chats yet") {
                    if host.offersNewChat {
                        EmptyStateActions(primary: "Start a chat", primaryIdentifier: "chats-start-chat", onPrimary: { startChat() })
                    }
                }
            } else {
                list(all)
            }
        } else if let check = host.updateNeeded {
            UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                .padding(Theme.Space.s4)
        } else if case .unreachable = host.state {
            EmptyState(.asleep, title: "\(host.name) is asleep") {
                EmptyStateActions(primary: "Try again", primaryIdentifier: "chats-try-again", onPrimary: { host.reconnect() })
            }
            .accessibilityIdentifier("threads-state")
        } else {
            VStack(spacing: Theme.Space.s3) {
                if host.isConnected || host.state == .connecting {
                    Spinner(tone: .running)
                }
                Text(host.workspaceError ?? host.stateText)
                    .font(Theme.Typeface.md)
                    .foregroundStyle(Theme.textMuted)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("threads-state")
            }
            .frame(maxWidth: .infinity)
            .padding(Theme.Space.s4)
            .padding(.top, Theme.Space.s8)
        }
    }

    private func list(_ all: [ChatItem]) -> some View {
        let needing = host.waitingCount
        let running = host.runningCount
        let trimmedQuery = query.trimmingCharacters(in: .whitespaces)
        let shown: [ChatItem] = if filter == .all && trimmedQuery.isEmpty {
            all
        } else {
            all.filter { filter.admits($0.thread) && $0.matchesTrimmed(trimmedQuery) }
        }
        return VStack(alignment: .leading, spacing: 0) {
            SearchWell(text: $query, prompt: "Search chats")
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.bottom, Theme.Space.s3 + Theme.Space.s0_5)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Theme.Space.s2) {
                    filterChip(.all, count: nil)
                    filterChip(.needsYou, count: needing)
                    filterChip(.running, count: running)
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
            }
            .padding(.bottom, Theme.Space.s3)
            if shown.isEmpty {
                EmptyState(.search, title: "No results")
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, item in
                        NavigationLink {
                            ThreadScreen(host: host, threadId: item.thread.id)
                                .hidesTabBar()
                        } label: {
                            ChatRow(thread: item.thread, projectName: item.project.name, updatedAtDate: item.updatedAtDate, last: i == shown.count - 1)
                                .equatable()
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("thread-\(item.thread.id)")
                        .contextMenu { menu(item) }
                        .riseIn(i)
                    }
                }
                .riseInScope()
                .padding(.bottom, Theme.Space.s4)
            }
        }
    }

    private func filterChip(_ f: ChatFilter, count: Int?) -> some View {
        Button {
            withThemeAnimation(reduceMotion: reduceMotion) { filter = f }
        } label: {
            Chip(text: f.title, on: filter == f, count: count)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(filter == f ? .isSelected : [])
        .accessibilityIdentifier("chats-filter-\(f.rawValue)")
    }

    /// The long-press menu: open, the card on the board, a new chat in the same project.
    @ViewBuilder private func menu(_ item: ChatItem) -> some View {
        Button {
            opened = OpenedThread(hostId: host.id, threadId: item.thread.id)
        } label: {
            Label { Text("Open") } icon: { Icon(.chat, size: .md) }
        }
        if let card = item.thread.card {
            Button {
                model.boardPlaces[host.id] = BoardPlace(projectId: item.project.id, column: BoardColumn(rawValue: card.column))
                model.tab = .board
            } label: {
                Label { Text("Open card on the board") } icon: { Icon(.board, size: .md) }
            }
        }
        if host.offersNewChat {
            Button {
                newChat = NewChatTarget(projectId: item.project.id)
            } label: {
                Label { Text("New chat in \(item.project.name)") } icon: { Icon(.compose, size: .md) }
            }
            .accessibilityIdentifier("new-chat-in-\(item.project.id)")
        }
    }

    private func startChat() {
        newChat = NewChatTarget(projectId: host.projects.count == 1 ? host.projects.first?.id : nil)
    }
}

/// The Chats filters.
enum ChatFilter: String, CaseIterable {
    case all, needsYou = "needs-you", running

    var title: String {
        switch self {
        case .all: return "All"
        case .needsYou: return "Needs you"
        case .running: return "Running"
        }
    }

    func admits(_ thread: ThreadSummary) -> Bool {
        switch self {
        case .all: return true
        case .needsYou: return thread.status == .awaitingApproval
        case .running: return thread.status == .running
        }
    }
}

/// A chat with its project, for the flat list.
struct ChatItem: Identifiable, Equatable {
    let thread: ThreadSummary
    let project: Project
    let updatedAtDate: Date?
    var id: String { thread.id }

    /// Every project's visible chats in one list: needs-you first, then newest.
    static func items(_ sections: [ThreadSection]) -> [ChatItem] {
        var keyed: [(offset: Int, item: ChatItem, waits: Bool, date: Date?)] = []
        var offset = 0
        for s in sections {
            for t in s.threads {
                let d = ChatRow.date(t.updatedAt)
                keyed.append((offset, ChatItem(thread: t, project: s.project, updatedAtDate: d), t.status == .awaitingApproval, d))
                offset += 1
            }
        }
        return keyed.sorted { a, b in
            if a.waits != b.waits { return a.waits }
            switch (a.date, b.date) {
            case let (da?, db?) where da != db: return da > db
            case (_?, nil): return true
            case (nil, _?): return false
            default: return a.offset < b.offset
            }
        }.map(\.item)
    }

    func matches(_ query: String) -> Bool {
        matchesTrimmed(query.trimmingCharacters(in: .whitespaces))
    }

    func matchesTrimmed(_ q: String) -> Bool {
        guard !q.isEmpty else { return true }
        return thread.title.localizedCaseInsensitiveContains(q) || project.name.localizedCaseInsensitiveContains(q)
    }
}

/// A filled search field (Calm v2 glass well): the magnifier and the field, 44 pt, radius 14.
struct SearchWell: View {
    @Binding var text: String
    let prompt: String

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            Icon(.search, size: .md)
                .foregroundStyle(Theme.textMuted)
            TextField(prompt, text: $text)
                .font(Theme.Typeface.callout)
                .foregroundStyle(Theme.text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityIdentifier("chats-search")
            if !text.isEmpty {
                Button { text = "" } label: {
                    Icon(.close, size: .sm).foregroundStyle(Theme.textMuted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, Theme.Space.s3 + Theme.Space.s0_5)
        .frame(minHeight: Theme.Size.touch)
        .calmWell(in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
    }
}

/// Where a new-chat sheet opens: a project, or none (it asks).
struct NewChatTarget: Identifiable {
    let id = UUID()
    let projectId: String?
}
