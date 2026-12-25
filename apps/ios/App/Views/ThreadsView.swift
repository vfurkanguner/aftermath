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
    @FocusState private var searching: Bool
    @AppStorage("ThreadListOptions") private var saved = ""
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

    private var searchOpen: Bool { searching || !query.isEmpty }
    private var stale: Bool { host.reach != .ready }

    var body: some View {
        List {
            Group {
                header
                if host.workspace == nil || host.nodes.isEmpty {
                    EmptyView()
                } else {
                    rows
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
        .themedScreen()
        .toast($toast)
        .fullScreenCover(item: $newChat) { target in
            NewChatSheet(hosts: [host], host: host, projectId: target.projectId) { opened = $0 }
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
                ScreenHeader("Threads") {
                    MacPicker(host: host, identifier: "chats-mac-picker")
                    if host.offersNewChat {
                        CircleButton(.add, label: "New thread", filled: true, side: Theme.Size.chip) { startThread() }
                            .accessibilityIdentifier("new-chat-button")
                    }
                }
            }
            if host.workspace != nil, !host.nodes.isEmpty {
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

    // MARK: rows

    @ViewBuilder private var rows: some View {
        let now = Date()
        let sections = ThreadList.sections(host.nodes, shownOptions, query: query, now: now)
        if sections.isEmpty {
            nothing
        } else {
            ForEach(sections) { section in
                let shown = isOpen(section)
                Group {
                    if query.isEmpty { heading(section, open: shown) }
                    if shown || !query.isEmpty {
                        ForEach(lines(section.nodes)) { line in
                            row(line, in: section, now: now)
                        }
                    }
                }
                .opacity(stale ? Theme.dimmedOpacity : 1)
            }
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
            guard !children.isEmpty else { return [Line(node: node, sub: false, expanded: nil)] }
            // Open by itself while something under it moves.
            let open = opens[node.id] ?? children.contains { $0.own != .quiet }
            return [Line(node: node, sub: false, expanded: open)] + (open ? children.map { Line(node: $0, sub: true, expanded: nil) } : [])
        }
    }

    private func row(_ line: Line, in section: ThreadListSection, now: Date) -> some View {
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
                run(.pin(threadId: thread.id, pinned: thread.pinnedAt == nil))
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
        if host.workspace != nil {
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

/// While the Mac is away and its last list shows: "Connecting to Studio", then, when that lasts, what
/// the list is from and what to do about it.
struct ReachNotice: View {
    let host: HostModel
    @Environment(AppModel.self) private var model

    var body: some View {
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
                                ForEach(ThreadSort.allCases, id: \.self) { Text(Self.name($0)).tag($0) }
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
