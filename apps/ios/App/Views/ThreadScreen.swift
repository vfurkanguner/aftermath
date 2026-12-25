import AftermathDesign
import AftermathKit
import SwiftUI

/// A thread: its own header, the transcript, and the composer under it.
struct ThreadScreen: View {
    let host: HostModel
    let threadId: String
    /// The card's key ("AFT-12") when opened from a board card.
    let cardKey: String?
    @State private var model: ThreadModel
    @State private var toast: String?
    /// The host's agents and models (`GetNewChatOptions`): the labels of the thread's agent and model.
    @State private var options = ChatOptionsLoader()
    /// Voice mode covers the screen (a full-screen cover fires onDisappear): the thread stays
    /// followed meanwhile, or its answer would never arrive to be spoken. So does the camera.
    @State private var covered = false
    /// The transcript is scrolled to (near) its end, so new events keep it there. Scrolled up to
    /// read, it stays put instead of being pulled back down on every streamed event.
    @State private var atBottom = true
    /// The replies already there when the reader scrolled up.
    @State private var repliesSeen = 0
    @State private var finding = false
    @State private var query = ""
    @State private var match = 0
    @State private var sizing = false
    @State private var renaming = false
    @State private var newName = ""
    @State private var openedChild: OpenedThread?
    /// The tab it was opened in.
    @State private var home = AppTab.chats
    /// Goes with the screen, however it closes.
    @State private var closing = Closing()
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(host: HostModel, threadId: String, cardKey: String? = nil, unsent: String? = nil, unsentError: String? = nil) {
        self.host = host
        self.threadId = threadId
        self.cardKey = cardKey
        let m = ThreadModel(threadId: threadId)
        if let unsent { m.restoreUnsent(unsent, error: unsentError) }
        _model = State(initialValue: m)
    }

    private var summary: ThreadSummary? { host.thread(threadId) }

    var body: some View {
        ScrollViewReader { proxy in
            transcript(proxy)
                .safeAreaInset(edge: .top, spacing: 0) {
                    VStack(spacing: 0) {
                        header
                        if finding {
                            FindBar(query: $query, position: matches.isEmpty ? 0 : match + 1, count: matches.count) { step in
                                go(step, proxy)
                            } close: {
                                finding = false
                                query = ""
                            }
                        }
                    }
                    .background(Theme.bg)
                }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    ComposerBar(host: host, model: model, options: options.options, projectName: host.project(for: summary?.projectId)?.name, covered: $covered)
                        .overlay(alignment: .top) {
                            if !atBottom, model.loaded { toBottom(proxy) }
                        }
                }
                .onChange(of: query) {
                    match = max(matches.count - 1, 0)
                    show(proxy)
                }
        }
        .themedScreen()
        .ownHeader()
        .toast($toast)
        .environment(\.showToast) { toast = $0 }
        .environment(model)
        .environment(host)
        .readsAtMessageSize()
        .sheet(isPresented: $sizing) { TextSizeSheet() }
        .alert("Rename thread", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                let title = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty { run(.rename(threadId: threadId, title: title)) }
            }
        }
        .navigationDestination(item: $openedChild) { o in
            ThreadScreen(host: host, threadId: o.threadId).hidesTabBar()
        }
        .onAppear {
            home = app.tab
            closing.then = { [model, host] in model.leave(host) }
            model.follow(host)
            if host.offersNewChat, options.options == nil { options.load(host) }
        }
        .onChange(of: host.workspaceAt) { model.check(against: summary, on: host) }
        .onChange(of: host.isConnected) { _, connected in
            if connected { model.tray.forgetUploads() }
        }
        .onDisappear {
            guard !covered else { return }
            model.stop()
            // Under another thread, or behind another tab, it is still open: its files stay.
            if openedChild == nil, app.tab == home { model.leave(host) }
        }
    }

    // MARK: header

    private var header: some View {
        HStack(spacing: Theme.Space.s3) {
            CircleButton(.chevronLeft, label: "Back") { dismiss() }
                .accessibilityIdentifier("thread-back")
            VStack(alignment: .leading, spacing: 0) {
                Text(title).font(Theme.Typeface.title).foregroundStyle(Theme.text)
                if !subtitle.isEmpty {
                    Text(subtitle).font(Theme.Typeface.base).foregroundStyle(Theme.textTertiary)
                }
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier(cardKey == nil ? "thread-title" : "thread-card-key")
            menu
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s1_5)
    }

    private var title: String { summary.map { $0.title.isEmpty ? "New thread" : $0.title } ?? "Thread" }

    private var subtitle: String {
        [cardKey, host.project(for: summary?.projectId)?.label, summary?.worktree?.branch].compactMap { $0 }.joined(separator: " · ")
    }

    private var menu: some View {
        Menu {
            let owner = host.paired.owner && host.isConnected
            if owner, let summary, summary.parentThreadId == nil {
                item(summary.pinnedAt == nil ? "Pin" : "Unpin", summary.pinnedAt == nil ? .pin : .unpin) {
                    run(.pin(threadId: threadId, pinned: summary.pinnedAt == nil))
                }
            }
            if host.isConnected {
                item("Rename", .edit) {
                    newName = summary?.title ?? ""
                    renaming = true
                }
            }
            item("Find in thread", .search) { finding = true }
            item("Text size", .textSize) { sizing = true }
                .accessibilityIdentifier("thread-text-size")
            if let card = summary?.card, let projectId = summary?.projectId {
                item("Show on the board", .board) {
                    app.boardPlaces[host.id] = BoardPlace(projectId: projectId, column: BoardColumn(rawValue: card.column))
                    if app.openThread != nil { app.openThread = nil } else if app.tab == .board { dismiss() }
                    app.tab = .board
                }
            }
            if owner, let summary, summary.card == nil, summary.parentThreadId == nil, !busy {
                Divider()
                item("Archive", .archive) {
                    run(.archive(threadId: threadId)) { dismiss() }
                }
            }
        } label: {
            CircleLabel(.more)
        }
        .accessibilityLabel("More")
        .accessibilityIdentifier("thread-menu")
    }

    private var busy: Bool { summary?.status == .running || summary?.status == .awaitingApproval }

    private func item(_ title: String, _ icon: IconName, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { MenuLabel(title, icon) }
    }

    private func run(_ call: SteerCall, then: @escaping () -> Void = {}) {
        let connection = host.connection
        Task {
            do {
                try await connection.perform(call)
                then()
            } catch { toast = ThreadModel.words(error) }
        }
    }

    // MARK: transcript

    private func transcript(_ proxy: ScrollViewProxy) -> some View {
        let lastTurnId = model.view.turns.last?.id
        let queueStopped = summary?.queuePaused != nil && summary?.queue.isEmpty == false
        let agent = ThreadAgent(summary: summary, options: options.options, mode: nil).name
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: Theme.Space.s6) {
                if !model.loaded {
                    HStack { Spacer(); Spinner(); Spacer() }.padding(.top, Theme.Space.s10)
                } else if model.view.turns.isEmpty, waiting.isEmpty {
                    EmptyState(.none, title: "No messages yet").padding(.top, Theme.Space.s16)
                }
                ForEach(model.view.turns) { turn in
                    // Equatable: a streamed event redraws only the turn it changed, not every
                    // turn's markdown.
                    TurnSection(turn: turn, last: turn.id == lastTurnId, queueStopped: queueStopped, agentName: agent)
                        .equatable()
                }
                if !children.isEmpty {
                    ChildThreads(nodes: children) { openedChild = OpenedThread(hostId: host.id, threadId: $0) }
                }
                if let error = model.error { InlineNotice(text: error) }
                ForEach(waiting) { message in
                    // Not while dictating: the words heard next would write over it.
                    WaitingBubble(message: message, hostName: host.name, editable: !model.dictating) {
                        host.outbox.remove(message.id)
                        model.draft = [message.text, model.draft].filter { !$0.isEmpty }.joined(separator: "\n")
                    }
                }
                Color.clear.frame(height: Theme.hairline).id("bottom")
                    .modifier(MarksBottom(atBottom: $atBottom))
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s3)
        }
        .defaultScrollAnchor(.bottom)
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .modifier(TracksBottom(atBottom: $atBottom))
        .onChange(of: atBottom) { _, bottom in
            if !bottom { repliesSeen = model.replies }
        }
        .onChange(of: model.view.lastSeq) {
            if atBottom { proxy.scrollTo("bottom", anchor: .bottom) }
        }
        // A new turn (a message sent) shows wherever the transcript was.
        .onChange(of: model.view.turns.count) { proxy.scrollTo("bottom", anchor: .bottom) }
        // The card written in, with its buttons, over the keyboard once that is up.
        .onChange(of: model.writingInCard) { _, writing in
            guard writing else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(400))
                withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
        }
        .onChange(of: waiting.count) { proxy.scrollTo("bottom", anchor: .bottom) }
        // On the transcript only: set on the whole screen, it also replaced the composer's own
        // identifiers (`composer-input`, `composer-send`) in the bottom inset.
        .accessibilityIdentifier("thread-screen")
    }

    private var waiting: [WaitingMessage] { host.outbox.of(threadId) }

    /// The threads this one started for what it does now.
    private var children: [ThreadNode] {
        guard let node = ThreadList.find(threadId, in: host.nodes) else { return [] }
        let since = model.view.turns.last?.startedAt
        let now = node.children.filter { child in
            if child.own != .quiet { return true }
            guard let since, let made = child.thread.createdAt.flatMap(ThreadList.date) else { return false }
            return made >= since
        }
        return now
    }

    private func toBottom(_ proxy: ScrollViewProxy) -> some View {
        let new = max(0, model.replies - repliesSeen)
        return Button {
            withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { proxy.scrollTo("bottom", anchor: .bottom) }
        } label: {
            Icon(.arrowDown)
                .foregroundStyle(Theme.text)
                .frame(width: Theme.Size.touch, height: Theme.Size.touch)
                .background(Circle().fill(Theme.pressed))
                .overlay(alignment: .topTrailing) {
                    if new > 0 { CountBadge(count: new, label: new == 1 ? "1 new message" : "\(new) new messages") }
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(new > 0 ? "Go to the end, \(new) new" : "Go to the end")
        .accessibilityIdentifier("thread-to-bottom")
        .offset(y: -Theme.Size.touch - Theme.Space.s2)
        .transition(.opacity)
    }

    // MARK: find

    private var matches: [String] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard finding, !q.isEmpty else { return [] }
        return model.view.turns.filter { $0.userText.localizedCaseInsensitiveContains(q) || $0.assistantText.localizedCaseInsensitiveContains(q) }.map(\.id)
    }

    private func go(_ step: Int, _ proxy: ScrollViewProxy) {
        let count = matches.count
        guard count > 0 else { return }
        match = (match + step + count) % count
        show(proxy)
    }

    private func show(_ proxy: ScrollViewProxy) {
        let found = matches
        guard found.indices.contains(match) else { return }
        withThemeAnimation(reduceMotion: reduceMotion) { proxy.scrollTo(found[match], anchor: .top) }
    }
}

/// Finds a word in the thread: the field, which message of how many, and the two ways to go.
private struct FindBar: View {
    @Binding var query: String
    let position: Int
    let count: Int
    let go: (Int) -> Void
    let close: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: Theme.Space.s1) {
            SearchField(text: $query, prompt: "Find in thread", identifier: "thread-find", focused: $focused)
            if !query.isEmpty {
                Text(count == 0 ? "None" : "\(position) of \(count)")
                    .font(Theme.Typeface.md)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textTertiary)
                    .padding(.leading, Theme.Space.s2)
                IconButton(.arrowUp, label: "Earlier") { go(-1) }.disabled(count < 2)
                IconButton(.arrowDown, label: "Later") { go(1) }.disabled(count < 2)
            }
            IconButton(.close, label: "Done finding", action: close)
                .accessibilityIdentifier("thread-find-close")
        }
        .padding(.leading, Theme.Space.s4)
        .padding(.trailing, Theme.Space.s2)
        .padding(.bottom, Theme.Space.s2)
        .onAppear { focused = true }
    }
}

/// Whether a scroll view shows (near) the end of its content, from its geometry (iOS 18).
private struct TracksBottom: ViewModifier {
    @Binding var atBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.maxY >= g.contentSize.height - Theme.Space.s10 * 2
            } action: { _, near in
                atBottom = near
            }
        } else {
            content
        }
    }
}

/// The same on iOS 17: whether the lazy stack has its last, empty row made.
private struct MarksBottom: ViewModifier {
    @Binding var atBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
        } else {
            content.onAppear { atBottom = true }.onDisappear { atBottom = false }
        }
    }
}

/// A message written while the Mac was away, faint until it goes.
private struct WaitingBubble: View {
    let message: WaitingMessage
    let hostName: String
    let editable: Bool
    let takeBack: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: Theme.Space.s1) {
            TrailingFraction { BubbleText(text: message.text).opacity(Theme.dimmedOpacity) }
            HStack(spacing: Theme.Space.s2) {
                Text(message.error ?? (message.sending == true ? "Sending" : "Sends when \(hostName) answers"))
                    .messageFont(.meta)
                    .foregroundStyle(message.error == nil ? Theme.textTertiary : Theme.status(.danger).fg)
                if message.sending != true, editable {
                    Button("Edit", action: takeBack)
                        .messageFont(.meta, weight: .semibold)
                        .foregroundStyle(Theme.text)
                        .buttonStyle(.plain)
                        .frame(minHeight: Theme.Size.touch)
                        .contentShape(Rectangle())
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("waiting-message")
    }
}

/// The threads this one split its work into, each with how it goes; under them how many are done.
private struct ChildThreads: View {
    let nodes: [ThreadNode]
    let open: (String) -> Void

    var body: some View {
        let done = nodes.filter { $0.own == .quiet }.count
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            VStack(spacing: 0) {
                ForEach(Array(nodes.enumerated()), id: \.element.id) { i, node in
                    if i > 0 { Hairline() }
                    Button { open(node.id) } label: { row(node) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("child-\(node.id)")
                }
            }
            .raisedSurface(in: CardShape())
            HStack(spacing: Theme.Space.s3) {
                StateShape(nodes.contains { $0.own == .needsYou } ? .needsYou : done == nodes.count ? .done : .working)
                Text("\(done) of \(nodes.count) done").messageFont(.step, weight: .medium).foregroundStyle(Theme.text)
            }
        }
    }

    private func row(_ node: ThreadNode) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
            StateShape(shape(node.own)).alignmentGuide(.firstTextBaseline) { $0[.bottom] - Theme.Space.s1 }
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(node.thread.title.isEmpty ? "New thread" : node.thread.title)
                    .messageFont(.step, weight: .bold)
                    .foregroundStyle(Theme.text)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text(words(node)).messageFont(.sub).foregroundStyle(Theme.textTertiary).lineLimit(1)
            }
            Spacer(minLength: 0)
            Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
        }
        .padding(Theme.Layout.cardPadding)
        .contentShape(Rectangle())
    }

    private func shape(_ state: ThreadNode.State) -> WorkState {
        switch state {
        case .working: return .working
        case .needsYou: return .needsYou
        case .failed: return .failed
        case .quiet: return .done
        }
    }

    private func words(_ node: ThreadNode) -> String {
        switch node.own {
        case .working: return node.thread.subagents.first(where: \.isRunning)?.description ?? "Working"
        case .needsYou: return "Needs you"
        case .failed: return "Failed"
        case .quiet: return "Done"
        }
    }
}

/// Runs `then` when the screen that holds it is gone for good. `onDisappear` can't tell: it also runs
/// under another thread or tab, and not at all for a screen already covered when its sheet closes.
@MainActor private final class Closing {
    var then: (@MainActor @Sendable () -> Void)?

    deinit {
        let then = then
        Task { @MainActor in then?() }
    }
}
