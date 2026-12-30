import AftermathDesign
import AftermathKit
import SwiftUI

/// The Threads tab: the chosen Mac's threads, or, with no Mac yet, a way to pair one.
struct ChatsTab: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if let host = model.chosenHost {
                ThreadsView(host: host).id(host.id)
            } else {
                VStack(spacing: 0) {
                    ScreenHeader("Threads")
                    Spacer()
                    EmptyState(.mac(.display, asleep: false), title: "No Macs yet") {
                        EmptyStateActions(primary: "Pair a Mac", primaryIdentifier: "chats-add-mac", onPrimary: { model.addMac() })
                    }
                    Spacer()
                }
                .themedScreen()
            }
        }
        .navigationTitle("Threads")
        .tabRoot()
    }
}

/// A Mac's threads: pinned ones first, then the rest with what needs the owner on top, each with the
/// threads it started. Search, "group by project" and the View sheet change what the list shows; all
/// of it works on the list already here, so it also works while the Mac is away.
struct ThreadsView: View {
    let host: HostModel
    @Environment(AppModel.self) private var model
    @State private var newChat: NewChatTarget?
    @State private var opened: OpenedThread?
    @State private var query = ""
    @State private var viewing = false
    @State private var renaming: ThreadSummary?
    @State private var newName = ""
    /// Threads and groups opened or closed by hand; the rest follow what is going on in them.
    @State private var opens: [String: Bool] = [:]
    @State private var toast: String?
    @State private var drag = ThreadDrag()
    /// Threads moved here, shown at once and until the Mac's list says the same.
    @State private var moves: [String: Move] = [:]
    @State private var moveCalls = 0
    @State private var lastMove: Task<Void, Never>?
    @FocusState private var searching: Bool
    @AppStorage("ThreadListOptions") private var saved = ""
    /// The bots show in place of the threads.
    @AppStorage("ThreadListBots") private var choseBots = false
    @State private var newBot = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var options: ThreadListOptions {
        (try? JSONDecoder().decode(ThreadListOptions.self, from: Data(saved.utf8))) ?? ThreadListOptions()
    }

    private func set(_ options: ThreadListOptions) {
        withThemeAnimation(reduceMotion: reduceMotion) {
            saved = (try? JSONEncoder().encode(options)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        }
    }

    /// A project of another Mac, or one gone since, filters nothing.
    private var shownOptions: ThreadListOptions {
        var o = options
        if let id = o.projectId, host.project(for: id) == nil { o.projectId = nil }
        return o
    }

    private var searchOpen: Bool { !onBots && (searching || !query.isEmpty) }
    private var stale: Bool { host.reach != .ready }
    private var onBots: Bool { choseBots && host.hasBots }

    var body: some View {
        let items = items(Date())
        List {
            Group {
                header.background { ThreadDropProbe(drag: drag) }
                if onBots {
                    ForEach(host.bots ?? []) { bot in
                        BotRow(bot: bot, thread: host.thread(bot.threadId)) { opened = OpenedThread(hostId: host.id, threadId: bot.threadId) }
                    }
                    .opacity(stale ? Theme.dimmedOpacity : 1)
                } else if host.workspace == nil || host.nodes.isEmpty {
                    EmptyView()
                } else if items.isEmpty {
                    nothing
                } else {
                    rows(items)
                }
            }
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
        }
        .listStyle(.plain)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .overlay { blank }
        .sensoryFeedback(.selection, trigger: drag.steps)
        .sensoryFeedback(.impact, trigger: drag.drops)
        .onChange(of: blocks(items), initial: true) { drag.blocks = $1 }
        .onChange(of: reduceMotion, initial: true) { drag.reduceMotion = $1 }
        .onChange(of: host.nodes) {
            // The Mac's list is the truth again once it agrees, or the thread is gone.
            guard !moves.isEmpty else { return }
            let now = Dictionary(host.nodes.map { ($0.id, ThreadSpot($0.thread)) }, uniquingKeysWith: { a, _ in a })
            moves = moves.filter { id, move in now[id].map { $0 != move.spot } ?? false }
        }
        .themedScreen()
        .toast($toast)
        .onChange(of: model.startThread, initial: true) { _, start in
            guard let start, start.hostId == host.id else { return }
            model.startThread = nil
            newChat = NewChatTarget(projectId: start.projectId)
        }
        .fullScreenCover(item: $newChat) { target in
            NewChatSheet(hosts: [host], host: host, projectId: target.projectId) { opened = $0 }
        }
        .fullScreenCover(isPresented: $newBot) {
            NewBotView(host: host) { opened = OpenedThread(hostId: host.id, threadId: $0) }
        }
        .sheet(isPresented: $viewing) {
            ThreadsViewSheet(host: host, options: shownOptions, change: set)
        }
        .alert("Rename thread", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { thread in
            TextField("Name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                let title = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty, title != thread.title { run(.rename(threadId: thread.id, title: title)) }
            }
        }
        .navigationDestination(item: $opened) { o in
            ThreadScreen(host: host, threadId: o.threadId, unsent: o.unsent, unsentError: o.unsentError)
                .hidesTabBar()
        }
        .refreshable { host.tryAgain() }
    }

    // MARK: header

    private var header: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !searchOpen {
                ScreenHeader("Threads", other: host.hasBots ? "Bots" : nil, onOther: onBots, mark: botsNeedYou) { choseBots = $0 } trailing: {
                    MacPicker(host: host, identifier: "chats-mac-picker")
                    if onBots {
                        if host.paired.owner {
                            CircleButton(.add, label: "New bot", filled: true, side: Theme.Size.chip) { newBot = true }
                                .accessibilityIdentifier("new-bot-button")
                        }
                    } else if host.offersNewChat {
                        CircleButton(.add, label: "New thread", filled: true, side: Theme.Size.chip) { startThread() }
                            .accessibilityIdentifier("new-chat-button")
                    }
                }
            }
            if onBots {
                ReachNotice(host: host)
            } else if host.workspace != nil, !host.nodes.isEmpty {
                HStack(spacing: Theme.Space.s2 + Theme.Space.s0_5) {
                    SearchField(text: $query, prompt: "Search", focused: $searching)
                    if searchOpen {
                        Button("Cancel") {
                            query = ""
                            searching = false
                        }
                        .font(Theme.Typeface.body.weight(.medium))
                        .foregroundStyle(Theme.text)
                        .buttonStyle(.plain)
                        .frame(minHeight: Theme.Size.touch)
                        .accessibilityIdentifier("chats-search-cancel")
                    } else {
                        CircleButton(.group, label: "Group by project", filled: options.grouping == .project) {
                            var o = options
                            o.grouping = o.grouping == .project ? .recent : .project
                            set(o)
                        }
                        .accessibilityAddTraits(options.grouping == .project ? .isSelected : [])
                        .accessibilityIdentifier("chats-group-project")
                        CircleButton(.filter, label: "View", filled: shownOptions.filtered) { viewing = true }
                            .accessibilityIdentifier("chats-view")
                    }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s2)
                if !searchOpen { ReachNotice(host: host) }
            }
        }
        .themeAnimation(value: searchOpen)
        .themeAnimation(value: host.reach)
    }

    private var botsNeedYou: Bool { (host.bots ?? []).contains { $0.line(host.thread($0.threadId)).state == .needsYou } }

    // MARK: rows

    private var nodes: [ThreadNode] { ThreadList.moved(host.nodes, moves.mapValues(\.spot)) }

    private func sections(_ now: Date) -> [ThreadListSection] {
        ThreadList.sections(nodes, shownOptions, query: query, now: now)
    }

    /// Threads move in Pinned and Threads by hand; other groupings have no pinned part.
    private var draggable: Bool { mayChange && query.isEmpty && shownOptions.grouping == .recent }

    /// One row of the list. All rows are of one `ForEach`: a thread that changes parts moves there.
    private struct Item: Identifiable {
        let section: ThreadListSection
        /// nil: the section's heading.
        let line: Line?
        let open: Bool
        let id: String
    }

    private func items(_ now: Date) -> [Item] {
        guard host.workspace != nil, !host.nodes.isEmpty else { return [] }
        var sections = sections(now)
        if let place = drag.place, shownOptions.grouping == .recent { sections = ThreadList.placed(sections, place) }
        return sections.flatMap { section -> [Item] in
            let open = isOpen(section)
            let heading = query.isEmpty ? [Item(section: section, line: nil, open: open, id: key(section))] : []
            guard open || !query.isEmpty else { return heading }
            return heading + lines(section.nodes).map { Item(section: section, line: $0, open: open, id: $0.id) }
        }
    }

    private func blocks(_ items: [Item]) -> [ThreadDrag.Block] {
        guard draggable else { return [] }
        return items.reduce(into: []) { out, item in
            if item.line?.sub == true {
                out[out.count - 1].rows += 1
            } else {
                out.append(ThreadDrag.Block(id: item.line?.id, pinned: item.section.kind == .pinned))
            }
        }
    }

    private func rows(_ items: [Item]) -> some View {
        ForEach(items) { item in
            Group {
                if let line = item.line { row(line, in: item.section) } else { heading(item.section, open: item.open) }
            }
            .opacity(stale ? Theme.dimmedOpacity : 1)
        }
    }

    /// A thread, or one under it, as one row of the list.
    private struct Line: Identifiable {
        let node: ThreadNode
        let sub: Bool
        let expanded: Bool?
        var id: String { node.id }
    }

    private func lines(_ nodes: [ThreadNode]) -> [Line] {
        guard query.isEmpty else { return nodes.map { Line(node: $0, sub: false, expanded: nil) } }
        func under(_ n: ThreadNode) -> [ThreadNode] { n.children.flatMap { [$0] + under($0) } }
        return nodes.flatMap { node -> [Line] in
            let children = under(node)
            // What is under a thread in hand goes with it, unseen.
            guard !children.isEmpty, drag.place?.id != node.id else { return [Line(node: node, sub: false, expanded: nil)] }
            // Open by itself while something under it moves.
            let open = opens[node.id] ?? children.contains { $0.own != .quiet }
            return [Line(node: node, sub: false, expanded: open)] + (open ? children.map { Line(node: $0, sub: true, expanded: nil) } : [])
        }
    }

    @ViewBuilder private func row(_ line: Line, in section: ThreadListSection) -> some View {
        if draggable, !line.sub {
            plainRow(line, in: section)
                .threadSlot(drag.place?.id == line.id)
                .contentShape([.dragPreview, .contextMenuPreview], RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous))
                .onDrag { drag.lift(line.id, resolve: resolve, drop: drop) }
                .accessibilityActions {
                    if host.placesThreads {
                        Button("Move up") { step(line.id, up: true) }
                        Button("Move down") { step(line.id, up: false) }
                    }
                }
        } else {
            plainRow(line, in: section)
        }
    }

    private func plainRow(_ line: Line, in section: ThreadListSection) -> some View {
        ThreadRow(node: line.node, sub: line.sub, expanded: line.expanded, highlight: query.trimmingCharacters(in: .whitespaces)) {
            withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { opens[line.id] = !(line.expanded ?? false) }
        } open: {
            opened = OpenedThread(hostId: host.id, threadId: line.id)
        }
        .contextMenu { menu(line) }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if case let .status(group) = section.kind, !line.sub, mayChange { marks(line.node, group) }
        }
    }

    @ViewBuilder private func marks(_ node: ThreadNode, _ group: ThreadStatusGroup) -> some View {
        switch group {
        case .toRead:
            Button("Done") { run(.mark(threadId: node.id, state: "done")) }.tint(Theme.action)
            Button("Later") { run(.mark(threadId: node.id, state: "later")) }.tint(Theme.iconMuted)
        case .later, .done:
            if node.thread.mark(at: Date()) != nil {
                Button("To read") { run(.mark(threadId: node.id, state: nil)) }.tint(Theme.action)
            }
        case .needsYou, .working:
            EmptyView()
        }
    }

    // MARK: headings

    private func isOpen(_ section: ThreadListSection) -> Bool {
        if let chosen = opens[key(section)] { return chosen }
        switch section.kind {
        // Put away: a count until opened, unless the filter asks for just them.
        case let .status(group): return shownOptions.status != nil || group != .later && group != .done
        default: return true
        }
    }

    private func key(_ section: ThreadListSection) -> String {
        switch section.kind {
        case .pinned: return "section-pinned"
        case .threads: return "section-threads"
        case let .project(p): return "project-\(p.id)"
        case let .status(g): return "status-\(g.rawValue)"
        case let .date(d): return "date-\(d.rawValue)"
        }
    }

    @ViewBuilder private func heading(_ section: ThreadListSection, open: Bool) -> some View {
        switch section.kind {
        case .pinned: quietHeading("Pinned", icon: .pin)
        case .threads: quietHeading("Threads", icon: .chat)
        case let .project(project): foldHeading(project.label, section, icon: nil, open: open)
        case let .status(group):
            switch group {
            case .needsYou: quietHeading("Needs you", count: section.nodes.count)
            case .working: quietHeading("Working", count: section.nodes.count)
            case .toRead: quietHeading("To read", count: section.nodes.count)
            case .later: foldHeading("Later", section, icon: .clock, open: open)
            case .done: foldHeading("Done", section, icon: .check, open: open)
            }
        case let .date(group):
            switch group {
            case .today: quietHeading("Today")
            case .yesterday: quietHeading("Yesterday")
            case .week: quietHeading("Last 7 days")
            case .older: quietHeading("Older")
            }
        }
    }

    private func quietHeading(_ title: String, icon: IconName? = nil, count: Int? = nil) -> some View {
        HStack(spacing: Theme.Space.s3) {
            if let icon { Icon(icon, size: .sm).frame(width: Theme.Size.stateColumn) }
            Text(title)
            if let count { Text("\(count)").monospacedDigit() }
        }
        .font(Theme.Typeface.md.weight(.semibold))
        .foregroundStyle(Theme.textTertiary)
        .padding(.horizontal, Theme.Layout.screenEdge)
        .padding(.top, Theme.Space.s4)
        .padding(.bottom, Theme.Space.s1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    /// A project, or threads put away: a heading that opens and closes.
    private func foldHeading(_ title: String, _ section: ThreadListSection, icon: IconName?, open: Bool) -> some View {
        Button {
            withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { opens[key(section)] = !open }
        } label: {
            HStack(spacing: Theme.Space.s3) {
                Group {
                    if let icon { Icon(icon, size: .sm) } else { chevron(open) }
                }
                .frame(width: Theme.Size.stateColumn)
                Text(title)
                    .font(Theme.Typeface.rowTitle)
                    .foregroundStyle(icon == nil ? Theme.text : Theme.textSecondary)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if icon != nil {
                    Text("\(section.nodes.count)").font(Theme.Typeface.md).monospacedDigit()
                    chevron(open)
                }
            }
            .foregroundStyle(Theme.textTertiary)
            .padding(.horizontal, Theme.Layout.screenEdge)
            .frame(minHeight: Theme.Size.listRow)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.top, Theme.Space.s2)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier(key(section))
    }

    private func chevron(_ open: Bool) -> some View {
        Icon(.chevronRight, size: .sm).rotationEffect(.degrees(open ? 90 : 0))
    }

    // MARK: menu

    /// Pinning, marking and archiving are the owner's; a person it is shared with may rename and stop.
    private var mayChange: Bool { host.paired.owner && host.isConnected }

    @ViewBuilder private func menu(_ line: Line) -> some View {
        let thread = line.node.thread
        if mayChange, !line.sub, query.isEmpty {
            item(thread.pinnedAt == nil ? "Pin" : "Unpin", thread.pinnedAt == nil ? .pin : .unpin) {
                pin(thread.id, thread.pinnedAt == nil)
            }
        }
        if host.isConnected {
            item("Rename", .edit) {
                newName = thread.title
                renaming = thread
            }
        }
        if let card = thread.card {
            item("Show on the board", .board) {
                model.boardPlaces[host.id] = BoardPlace(projectId: thread.projectId, column: BoardColumn(rawValue: card.column))
                model.tab = .board
            }
        }
        let project = line.node.project
        if host.offersNewChat, !project.isGeneral || host.offersNoProject {
            item(project.isGeneral ? "New daily thread" : "New thread in \(project.name)", .compose) { newChat = NewChatTarget(projectId: thread.projectId) }
                .accessibilityIdentifier("new-chat-in-\(thread.projectId)")
        }
        let busy = thread.status == .running || thread.status == .awaitingApproval
        if mayChange, !busy, thread.card == nil, thread.parentThreadId == nil {
            Divider()
            item("Archive", .archive) { run(.archive(threadId: thread.id)) }
        }
        if host.isConnected, busy {
            Divider()
            Button(role: .destructive) {
                run(.interrupt(threadId: thread.id))
            } label: {
                MenuLabel("Stop", .stop)
            }
        }
    }

    private func item(_ title: String, _ icon: IconName, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { MenuLabel(title, icon) }
    }

    private func run(_ call: SteerCall) {
        let connection = host.connection
        Task {
            do { try await connection.perform(call) } catch { toast = ThreadModel.words(error) }
        }
    }

    // MARK: moving

    /// A thread's place given here, by which call.
    private struct Move {
        let spot: ThreadSpot
        let call: Int
    }

    /// Where a thread goes that is held over a place: just there, or, in a part that sorts itself,
    /// where that part has it.
    private func resolve(_ held: ThreadPlace) -> ThreadPlace? {
        guard let home = ThreadList.place(of: held.id, in: sections(Date())) else { return nil }
        if host.placesThreads, home.pinned == held.pinned || ThreadList.byHand(pinned: held.pinned, shownOptions.sort) { return held }
        if home.pinned == held.pinned { return home }
        let there = ThreadList.moved(nodes, [held.id: ThreadSpot(pinned: held.pinned, position: nil)])
        return ThreadList.place(of: held.id, in: ThreadList.sections(there, shownOptions, now: Date()))
    }

    /// Puts a thread there. In a part that sorts itself, the owner's own order takes over.
    private func drop(_ place: ThreadPlace) {
        let sections = sections(Date())
        guard let home = ThreadList.place(of: place.id, in: sections), home != place else { return }
        let byHand = ThreadList.byHand(pinned: place.pinned, shownOptions.sort)
        guard host.placesThreads, byHand || home.pinned == place.pinned else { return pin(place.id, place.pinned) }
        let order = ThreadList.order(nodes, shownOptions.sort, place, in: sections)
        let spots = order.enumerated().map { ($1, ThreadSpot(pinned: place.pinned, position: $0 + 1)) }
        let was = options.sort
        move(.place(threadId: place.id, pinned: place.pinned, order: order), Dictionary(uniqueKeysWithValues: spots)) {
            // Not taken: the list sorts itself again.
            if !byHand, options.sort == .manual { sort(by: was) }
        }
        if !byHand {
            sort(by: .manual)
            toast = "Your own order now. Change it in View."
        }
    }

    private func sort(by sort: ThreadSort) {
        var o = options
        o.sort = sort
        set(o)
    }

    /// One place up or down, for those who do not drag. Past the end of a part is the other one.
    private func step(_ id: String, up: Bool) {
        let ids = sections(Date()).flatMap { section in [(String?.none, section.kind == .pinned)] + section.nodes.map { ($0.id, section.kind == .pinned) } }
        guard let i = ids.firstIndex(where: { $0.0 == id }) else { return }
        let rest = ids.filter { $0.0 != id }
        let at = up ? i - 1 : i + 1
        guard at >= (ids[0].1 ? 1 : 0), at <= rest.count else { return }
        let pinned = rest[..<at].last { $0.0 == nil }?.1 ?? true
        let held = ThreadPlace(id: id, pinned: pinned, before: at < rest.count ? rest[at].0 : nil)
        if let place = resolve(held) { drop(place) }
    }

    private func pin(_ id: String, _ pinned: Bool) {
        move(.pin(threadId: id, pinned: pinned), [id: ThreadSpot(pinned: pinned, position: nil)])
    }

    /// Shows the move at once, and takes it back when the Mac did not take it. One call at a time:
    /// each order says how the whole part stands.
    private func move(_ call: SteerCall, _ spots: [String: ThreadSpot], failed: @escaping () -> Void = {}) {
        moveCalls += 1
        let number = moveCalls
        withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) {
            moves.merge(spots.mapValues { Move(spot: $0, call: number) }) { $1 }
        }
        let connection = host.connection
        let before = lastMove
        let sent = Task {
            await before?.value
            do { try await connection.perform(call) } catch {
                toast = ThreadModel.words(error)
                forget(number)
                failed()
            }
        }
        lastMove = sent
        Task {
            await sent.value
            // Its list follows within a moment; one that never says so is right all the same.
            try? await Task.sleep(for: .seconds(5))
            forget(number)
        }
    }

    private func forget(_ call: Int) {
        guard moves.values.contains(where: { $0.call == call }) else { return }
        withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { moves = moves.filter { $1.call != call } }
    }

    private func startThread() {
        newChat = NewChatTarget(projectId: nil)
    }

    // MARK: nothing to list

    private var nothing: some View {
        VStack {
            if query.isEmpty {
                EmptyState(.none, title: "Nothing here") {
                    Button("Show all") {
                        var o = options
                        o.status = nil
                        o.projectId = nil
                        o.agent = nil
                        set(o)
                    }
                    .buttonStyle(.secondary)
                }
            } else {
                EmptyState(.none, title: "Nothing matches “\(query)”") {
                    Button("Clear search") { query = "" }.buttonStyle(.secondary)
                }
            }
        }
        .padding(.top, Theme.Space.s16)
    }

    /// The Mac has no threads, or no list was ever read from it.
    @ViewBuilder private var blank: some View {
        if onBots {
            if host.bots?.isEmpty == true {
                EmptyState(.icon(.agent), title: "No bots yet", message: "Give one a job.") {
                    EmptyStateActions(primary: "New bot", primaryIdentifier: "bots-new", onPrimary: { newBot = true })
                }
            }
        } else if host.workspace != nil {
            if host.nodes.isEmpty {
                EmptyState(.shape(.needsYou), title: "No threads yet") {
                    if host.offersNewChat {
                        EmptyStateActions(primary: "Start a thread", primaryIdentifier: "chats-start-chat", onPrimary: { startThread() })
                    }
                }
            }
        } else if let check = host.updateNeeded {
            UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                .padding(.horizontal, Theme.Layout.screenEdge)
        } else if let cloud = host.cloud {
            EmptyState(.mac(MacKind(name: host.name), asleep: cloud != .waking), title: cloud.title(host.name)) {
                if cloud.offersWake { EmptyStateActions(primary: "Wake", primaryIdentifier: "chats-wake", onPrimary: { host.wake() }) }
            }
            .accessibilityIdentifier("threads-state")
        } else if host.reach == .slow {
            EmptyState(.mac(MacKind(name: host.name), asleep: true), title: "\(host.name) is asleep") {
                EmptyStateActions(primary: "Try again", primaryIdentifier: "chats-try-again", onPrimary: { host.tryAgain() })
            }
            .accessibilityIdentifier("threads-state")
        } else {
            HStack(spacing: Theme.Space.s3) {
                StateShape(.working)
                Text(host.workspaceError ?? (host.state == .unpaired ? host.stateText : "Connecting to \(host.name)"))
                    .font(Theme.Typeface.callout.weight(.semibold))
                    .foregroundStyle(Theme.text)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("threads-state")
        }
    }
}

/// The header's Mac pill; a menu when there is more than one.
struct MacPicker: View {
    let host: HostModel
    let identifier: String
    @Environment(AppModel.self) private var model

    var body: some View {
        HeaderPicker(host.name, choosable: model.hosts.count > 1, identifier: identifier) {
            Picker("Mac", selection: Binding(get: { host.id }, set: { model.chosenHostId = $0 })) {
                ForEach(model.hosts) { h in Text(h.name).tag(h.id) }
            }
        }
    }
}

/// A cloud host that sleeps or wakes, in one line: "Asleep" and "Wake", "Waking…", or why it can't.
struct CloudNotice: View {
    let host: HostModel
    let cloud: CloudPresence

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            StateShape(shape)
            Text(words)
                .font(Theme.Typeface.callout.weight(.semibold))
                .foregroundStyle(Theme.textSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            if cloud.offersWake {
                Button("Wake") { host.wake() }
                    .buttonStyle(.text)
                    .frame(minHeight: Theme.Size.touch)
                    .accessibilityLabel("Wake \(host.name)")
                    .accessibilityIdentifier("cloud-wake")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("cloud-notice")
    }

    private var words: String {
        if case let .problem(why) = cloud { return why.message }
        return cloud.label
    }

    private var shape: WorkState {
        switch cloud {
        case .asleep: return .queued
        case .waking: return .working
        case .problem: return .failed
        }
    }
}

extension CloudPresence {
    /// Over an empty screen, where the host has no other name.
    func title(_ name: String) -> String {
        switch self {
        case .asleep: return "\(name) is asleep"
        case .waking: return "Waking \(name)…"
        case let .problem(why): return why.message
        }
    }
}

/// While the Mac is away and its last list shows: "Connecting to Studio", then, when that lasts, what
/// the list is from and what to do about it.
struct ReachNotice: View {
    let host: HostModel
    @Environment(AppModel.self) private var model

    var body: some View {
        if let cloud = host.cloud {
            CloudNotice(host: host, cloud: cloud)
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s2)
        } else {
            reach
        }
    }

    @ViewBuilder private var reach: some View {
        switch host.reach {
        case .ready:
            if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                    .padding(.horizontal, Theme.Layout.screenEdge)
                    .padding(.vertical, Theme.Space.s2)
            } else if host.state == .unpaired {
                InlineNotice(text: "\(host.name) ended the pairing. Remove it in Settings, then pair it again.")
                    .padding(.horizontal, Theme.Layout.screenEdge)
                    .padding(.vertical, Theme.Space.s2)
            }
        case .connecting:
            HStack(spacing: Theme.Space.s3) {
                StateShape(.working).frame(width: Theme.Size.stateColumn)
                Text("Connecting to \(host.name)")
                    .font(Theme.Typeface.callout.weight(.semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("reach-connecting")
        case .slow:
            VStack(alignment: .leading, spacing: Theme.Space.s3) {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    StateShape(.working)
                    VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                        Text("\(host.name) is slow to answer")
                            .font(Theme.Typeface.rowTitle)
                            .foregroundStyle(Theme.text)
                        Text("Still trying.\(from)")
                            .font(Theme.Typeface.md)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
                HStack(spacing: Theme.Space.s2) {
                    Button("Try again") { host.tryAgain() }
                        .buttonStyle(.primary)
                        .accessibilityIdentifier("reach-try-again")
                    let others = model.hosts.filter { $0.id != host.id }
                    if !others.isEmpty {
                        Menu {
                            ForEach(others) { h in Button(h.name) { model.chosenHostId = h.id } }
                        } label: {
                            Text("Use another Mac")
                                .font(Theme.Typeface.callout.weight(.bold))
                                .foregroundStyle(Theme.text)
                                .padding(.horizontal, Theme.Space.s4)
                                .frame(minHeight: Theme.Size.buttonSmall)
                                .background(Capsule().fill(Theme.hover))
                        }
                    }
                }
            }
            .padding(Theme.Layout.cardPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .raisedSurface(in: CardShape())
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("reach-slow")
        }
    }

    private var from: String {
        guard let at = host.listAt else { return "" }
        let time = Calendar.current.isDateInToday(at) ? at.formatted(date: .omitted, time: .shortened) : at.formatted(.dateTime.month(.abbreviated).day())
        return " These threads are from \(time)."
    }
}

/// A search field: a grey capsule with the magnifier, 44 pt.
struct SearchField: View {
    @Binding var text: String
    let prompt: String
    var identifier = "chats-search"
    var fill = Theme.hover
    var focused: FocusState<Bool>.Binding

    var body: some View {
        HStack(spacing: Theme.Space.s2 + Theme.Space.s0_5) {
            Icon(.search).foregroundStyle(Theme.textTertiary)
            TextField(text: $text) { Text(prompt).foregroundStyle(Theme.textTertiary) }
                .font(Theme.Typeface.body)
                .foregroundStyle(Theme.text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused(focused)
                .accessibilityLabel(prompt)
                .accessibilityIdentifier(identifier)
            if !text.isEmpty {
                Button { text = "" } label: {
                    Icon(.close, size: .sm)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: Theme.Size.touch, height: Theme.Size.touch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, -Theme.Space.s4)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .frame(minHeight: Theme.Size.touch)
        .background(Capsule().fill(fill))
        .contentShape(Capsule())
        .onTapGesture { focused.wrappedValue = true }
    }
}

/// The View sheet: how the list is grouped and sorted, and what it leaves out.
struct ThreadsViewSheet: View {
    let host: HostModel
    @State var options: ThreadListOptions
    let change: (ThreadListOptions) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            SheetHeader("View") {
                if options.filtered {
                    Button("Clear all") {
                        options.status = nil
                        options.projectId = nil
                        options.agent = nil
                    }
                    .buttonStyle(.secondary)
                    .accessibilityIdentifier("view-clear")
                } else {
                    CloseButton { dismiss() }
                }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s4) {
                    SectionHeader("Group by")
                    SegmentedControl([(.recent, "None"), (.project, "Project"), (.status, "Status"), (.date, "Date")], selection: $options.grouping)
                        .accessibilityIdentifier("view-group")
                    RowGroup(fill: Theme.hover) {
                        choice("Sort by", value: Self.name(options.sort)) {
                            Picker("Sort by", selection: $options.sort) {
                                ForEach(ThreadSort.allCases.filter { $0 != .manual || host.placesThreads || options.sort == .manual }, id: \.self) { Text(Self.name($0)).tag($0) }
                            }
                        }
                    }
                    SectionHeader("Filter").padding(.top, Theme.Space.s3)
                    RowGroup(fill: Theme.hover) {
                        choice("Status", value: options.status.map(Self.name) ?? "All") {
                            Picker("Status", selection: $options.status) {
                                Text("All").tag(ThreadStatusGroup?.none)
                                ForEach(ThreadStatusGroup.allCases, id: \.self) { Text(Self.name($0)).tag(ThreadStatusGroup?.some($0)) }
                            }
                        }
                        RowDivider()
                        choice("Project", value: host.project(for: options.projectId)?.label ?? "All") {
                            Picker("Project", selection: $options.projectId) {
                                Text("All").tag(String?.none)
                                ForEach(host.projects) { Text($0.name).tag(String?.some($0.id)) }
                                if let general = host.generalProject { Text(general.label).tag(String?.some(general.id)) }
                            }
                        }
                        if agents.count > 1 {
                            RowDivider()
                            choice("Agent", value: options.agent.map(Self.agentName) ?? "All") {
                                Picker("Agent", selection: $options.agent) {
                                    Text("All").tag(String?.none)
                                    ForEach(agents, id: \.self) { Text(Self.agentName($0)).tag(String?.some($0)) }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s2)
            }
            .scrollBounceBehavior(.basedOnSize)
            PrimaryButton("Done", fullWidth: true) { dismiss() }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s3)
                .accessibilityIdentifier("view-done")
        }
        .appSheet()
        .onChange(of: options) { change(options) }
    }

    private var agents: [String] {
        Array(Set(host.threadsById.values.compactMap(\.agent))).sorted()
    }

    private func choice<P: View>(_ title: String, value: String, @ViewBuilder picker: () -> P) -> some View {
        Menu { picker() } label: {
            HStack(spacing: Theme.Space.s3) {
                Text(title).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
                Text(value).font(Theme.Typeface.body).foregroundStyle(Theme.textTertiary).lineLimit(1)
                Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
            }
            .padding(.horizontal, Theme.Space.s4)
            .frame(minHeight: Theme.Size.buttonLarge)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("\(title), \(value)")
    }

    private static func name(_ sort: ThreadSort) -> String {
        switch sort {
        case .activity: return "Last activity"
        case .created: return "Newest first"
        case .name: return "Name"
        case .manual: return "Manual"
        }
    }

    private static func name(_ group: ThreadStatusGroup) -> String {
        switch group {
        case .needsYou: return "Needs you"
        case .working: return "Working"
        case .toRead: return "To read"
        case .later: return "Later"
        case .done: return "Done"
        }
    }

    private static func agentName(_ id: String) -> String { id.prefix(1).uppercased() + id.dropFirst() }
}

/// Where a new-thread sheet opens: a project, or none (it asks).
struct NewChatTarget: Identifiable {
    let id = UUID()
    let projectId: String?
}
