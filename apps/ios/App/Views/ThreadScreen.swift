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
    /// Hides the header & composer during fast scrolling and reveals them when scrolling stops.
    @State private var chromeHidden = false
    @State private var headerHeight: CGFloat = Theme.Size.touch + Theme.Space.s3
    @State private var composerHeight: CGFloat = Theme.Size.touch * 2 + Theme.Space.s8
    /// Imperative scroll request (jump-to-bottom button, send from this phone, or Find in thread).
    @State private var scrollCommand: TranscriptScrollCommand?
    @State private var scrollCommandSeq = 0
    /// The replies already there when the reader scrolled up.
    @State private var repliesSeen = 0
    @State private var finding = false
    @State private var query = ""
    @State private var match = 0
    @State private var sizing = false
    @State private var renaming = false
    @State private var newName = ""
    @State private var openedChild: OpenedThread?
    @State private var editing = false
    /// The tab it was opened in.
    @State private var home = AppTab.chats
    /// Goes with the screen, however it closes.
    @State private var closing = Closing()
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(host: HostModel, threadId: String, cardKey: String? = nil, unsent: String? = nil, unsentError: String? = nil, review: Bool = false) {
        self.host = host
        self.threadId = threadId
        self.cardKey = cardKey
        let m = ThreadModel(threadId: threadId)
        m.reviewFirst = review
        if let unsent { m.restoreUnsent(unsent, error: unsentError) }
        _model = State(initialValue: m)
    }

    private var summary: ThreadSummary? { host.thread(threadId) }
    private var bot: Bot? { host.bot(of: threadId) }

    var body: some View {
        let hideChrome = chromeHidden && !finding && !model.dictating && !model.writingInCard
        ZStack {
            transcript
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()

            VStack(spacing: 0) {
                VStack(spacing: 0) {
                    header
                    if finding {
                        FindBar(query: $query, position: matches.isEmpty ? 0 : match + 1, count: matches.count) { step in
                            go(step)
                        } close: {
                            finding = false
                            query = ""
                        }
                    }
                }
                .background(Theme.bg.ignoresSafeArea(edges: .top))
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { newHeight in
                    if newHeight > 0, abs(newHeight - headerHeight) > 0.5 { headerHeight = newHeight }
                }
                .offset(y: hideChrome ? -(headerHeight + Theme.Space.s16) : 0)
                .opacity(hideChrome ? 0 : 1)
                .allowsHitTesting(!hideChrome)
                .animation(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: reduceMotion), value: hideChrome)

                Spacer(minLength: 0)
                    .allowsHitTesting(false)

                VStack(spacing: 0) {
                    ZStack(alignment: .bottom) {
                        LinearGradient(colors: [Theme.bg.opacity(0), Theme.bg], startPoint: .top, endPoint: .bottom)
                            .frame(height: Theme.Size.composerFade)
                            .allowsHitTesting(false)
                        if !atBottom, model.loaded {
                            toBottom
                                .padding(.bottom, Theme.Space.s2)
                        }
                    }
                    bottom
                        .onGeometryChange(for: CGFloat.self) { proxy in
                            proxy.size.height
                        } action: { newHeight in
                            if newHeight > 0, abs(newHeight - composerHeight) > 0.5 { composerHeight = newHeight }
                        }
                }
                .offset(y: hideChrome ? (composerHeight + Theme.Space.s16) : 0)
                .opacity(hideChrome ? 0 : 1)
                .allowsHitTesting(!hideChrome)
                .animation(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: reduceMotion), value: hideChrome)
            }
        }
        .onChange(of: query) {
            match = max(matches.count - 1, 0)
            showMatch()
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
        .navigationDestination(isPresented: $editing) {
            if let bot { BotEditView(host: host, botId: bot.id) { dismiss() }.hidesTabBar() }
        }
        .sheet(item: Binding(get: { model.bot.sheet }, set: { model.bot.sheet = $0 })) { which in
            FittedSheet {
                SheetHeader(which == .starts ? "Starts" : "Asks first", identifier: "bot-sheet-close") { model.bot.sheet = nil }
                Group {
                    if let bot, which == .starts { BotWishes(bot: bot, host: host, asker: model.bot) }
                    if let bot, which == .asks { BotAsksRows(bot: bot, host: host, asker: model.bot, fill: Theme.hover) }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s3)
            }
        }
        .onChange(of: model.bot.failure) { _, why in if let why { toast = why } }
        .onChange(of: bot?.step) { if atBottom { issueScroll(.bottom(animated: true)) } }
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
            if openedChild == nil, !editing, app.tab == home { model.leave(host) }
        }
    }

    // MARK: header

    /// Under the conversation: the composer, or what a bot waits for in its place.
    private var bottom: some View {
        VStack(spacing: 0) {
            let approval = bot == nil ? nil : model.view.turns.last?.pendingApprovals.first
            if let bot, let approval, bot.owner != nil {
                BotWaits(host: host, model: model, bot: bot, needs: approval.botQuestion?.needs ?? "This")
            } else if let bot, let approval, let question = approval.botQuestion {
                BotPermission(host: host, model: model, bot: bot, approval: approval, question: question).id(approval.requestId)
            } else {
                if let bot, bot.owner == nil, approval == nil {
                    // A key typed for one address is never kept for another.
                    BotWants(host: host, model: model, bot: bot).id(bot.keyWish.map { "\($0.host) \($0.name)" })
                }
                ComposerBar(host: host, model: model, options: options.options, projectName: host.project(for: summary?.projectId)?.name, bot: bot, covered: $covered)
            }
        }
    }

    @ViewBuilder private var header: some View {
        if let bot { botHeader(bot) } else { threadHeader }
    }

    private func botHeader(_ bot: Bot) -> some View {
        HStack(spacing: Theme.Space.s3) {
            CircleButton(.chevronLeft, label: "Back") { dismiss() }
                .accessibilityIdentifier("thread-back")
            HStack(spacing: Theme.Space.s3) {
                BotAvatar(look: bot.look, side: Theme.Size.botHeader, grey: bot.grey)
                VStack(alignment: .leading, spacing: 0) {
                    Text(bot.title).font(Theme.Typeface.title).foregroundStyle(Theme.text)
                    if !bot.under.isEmpty { Text(bot.under).font(Theme.Typeface.base).foregroundStyle(Theme.textTertiary) }
                }
                .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("thread-title")
            if bot.owner == nil {
                CircleButton(.more, label: "Edit \(bot.title)") { editing = true }
                    .accessibilityIdentifier("bot-edit")
            } else {
                // The name stays in the middle.
                Color.clear.frame(width: Theme.Size.touch, height: Theme.Size.touch)
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s1_5)
    }

    private var threadHeader: some View {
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

    private func issueScroll(_ target: TranscriptScrollCommand.Target) {
        scrollCommandSeq += 1
        scrollCommand = TranscriptScrollCommand(id: scrollCommandSeq, target: target)
    }

    private var transcript: some View {
        let queueStopped = summary?.queuePaused != nil && summary?.queue.isEmpty == false
        let agent = ThreadAgent(summary: summary, options: options.options, mode: nil).name
        return TranscriptCollectionView(
            host: host,
            model: model,
            turns: model.view.turns,
            // Nothing comes for one without a message.
            loaded: model.loaded || summary?.lastSeq == 0,
            error: model.error,
            queueStopped: queueStopped,
            agentName: agent,
            bot: bot,
            children: children,
            waiting: waiting,
            dictating: model.dictating,
            topChromeInset: headerHeight,
            bottomChromeInset: composerHeight,
            suppressChromeHide: finding || model.dictating || model.writingInCard,
            scrollCommand: scrollCommand,
            atBottom: $atBottom,
            chromeHidden: $chromeHidden,
            onOpenChild: { openedChild = OpenedThread(hostId: host.id, threadId: $0) },
            onEditWaiting: { message in
                host.outbox.remove(message.id)
                model.draft = [message.text, model.draft].filter { !$0.isEmpty }.joined(separator: "\n")
            }
        )
        .onChange(of: atBottom) { _, bottom in
            if !bottom { repliesSeen = model.replies }
        }
        // Only a message sent from this phone (or queued offline here) pulls the reader back to
        // the end; remote events never yank a reader who scrolled up to read earlier turns.
        .onChange(of: model.userSendNonce) { issueScroll(.bottom(animated: true)) }
        .onChange(of: waiting.count) { _, count in
            if count > 0 { issueScroll(.bottom(animated: true)) }
        }
        // The card written in, with its buttons, over the keyboard once that is up.
        .onChange(of: model.writingInCard) { _, writing in
            guard writing else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(350))
                issueScroll(.bottom(animated: true))
            }
        }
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

    private var toBottom: some View {
        let new = max(0, model.replies - repliesSeen)
        return Button {
            issueScroll(.bottom(animated: true))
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
        .transition(.opacity)
    }

    // MARK: find

    private var matches: [String] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard finding, !q.isEmpty else { return [] }
        return model.view.turns.filter { $0.userText.localizedCaseInsensitiveContains(q) || $0.assistantText.localizedCaseInsensitiveContains(q) }.map(\.id)
    }

    private func go(_ step: Int) {
        let count = matches.count
        guard count > 0 else { return }
        match = (match + step + count) % count
        showMatch()
    }

    private func showMatch() {
        let found = matches
        guard found.indices.contains(match) else { return }
        issueScroll(.turn(found[match], animated: true))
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

/// A message written while the Mac was away, faint until it goes.
struct WaitingBubble: View {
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
struct ChildThreads: View {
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
