import AftermathDesign
import AftermathKit
import SwiftUI

/// The Chats tab (Calm redesign 2): the chosen Mac's threads, or, with no Mac yet, a way to add one.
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
                        EmptyState(illustration: .machines, title: "No Mac yet", message: "Add a Mac running Aftermath to see its chats here.") {
                            PrimaryButton("Add a Mac", icon: .scan) { model.addMac() }
                                .accessibilityIdentifier("chats-add-mac")
                        }
                        .padding(.top, Theme.Space.s8)
                    }
                }
                .themedScreen()
            }
        }
        .navigationTitle("Chats")
        .tabRoot()
    }
}

/// A host's threads (spec §7.3): by project, approvals first then newest; running turns spin, a
/// thread waiting for approval has a warning dot. Calm redesign 2: under the Chats header, with
/// the Mac picker and the "New" pill.
struct ThreadsView: View {
    let host: HostModel
    @Environment(AppModel.self) private var model
    /// The new-chat sheet, open for a project (nil: it asks for one).
    @State private var newChat: NewChatTarget?
    @State private var opened: OpenedThread?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                content
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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

    /// "Chats / 1 needs you", the "New" pill, and the Mac picker under them.
    private var header: some View {
        let waiting = host.waitingCount
        return ScreenHeader("Chats", detail: waiting > 0 ? "\(waiting) \(waiting == 1 ? "needs" : "need") you" : nil) {
            if host.offersNewChat {
                // One project: that one; several: the sheet asks first.
                HeaderPill("New", icon: .add) { newChat = NewChatTarget(projectId: host.projects.count == 1 ? host.projects.first?.id : nil) }
                    .accessibilityIdentifier("new-chat-button")
            }
        } below: {
            HeaderPicker(host.name, note: host.pickerNote, choosable: model.hosts.count > 1, identifier: "chats-mac-picker") {
                Picker("Mac", selection: Binding(get: { host.id }, set: { model.chosenHostId = $0 })) {
                    ForEach(model.hosts) { h in Text(h.name).tag(h.id) }
                }
            }
        }
    }

    @ViewBuilder private var content: some View {
        Group {
            if let workspace = host.workspace {
                let sections = workspace.sections
                if sections.isEmpty {
                    EmptyState(illustration: .emptyChats, title: "No chats yet", message: "Start one and tell an agent on \(host.name) what to work on.") {
                        if host.offersNewChat {
                            PrimaryButton("New chat", icon: .compose) {
                                newChat = NewChatTarget(projectId: host.projects.count == 1 ? host.projects.first?.id : nil)
                            }
                        }
                    }
                    .padding(.top, Theme.Space.s8)
                } else {
                    LazyVStack(alignment: .leading, spacing: Theme.Space.s6) {
                        ForEach(sections) { section in
                            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                                SectionHeader(section.project.name) {
                                    if host.offersNewChat {
                                        IconButton(.compose, label: "New chat in \(section.project.name)", size: .md) {
                                            newChat = NewChatTarget(projectId: section.project.id)
                                        }
                                        .accessibilityIdentifier("new-chat-in-\(section.project.id)")
                                    }
                                }
                                RowGroup {
                                    ForEach(Array(section.threads.enumerated()), id: \.element.id) { i, thread in
                                        if i > 0 { RowDivider(inset: ThreadRow.dividerInset) }
                                        NavigationLink {
                                            ThreadScreen(host: host, threadId: thread.id)
                                                .hidesTabBar()
                                        } label: {
                                            ThreadRow(thread: thread)
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityIdentifier("thread-\(thread.id)")
                                    }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.bottom, Theme.Space.s4)
                }
            } else if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                    .padding(Theme.Space.s4)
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
    }
}

extension HostModel {
    /// Threads waiting for approval (the Chats header, and with every Mac's, the tab's badge).
    var waitingCount: Int {
        (workspace?.sections ?? []).reduce(0) { sum, section in
            sum + section.threads.filter { $0.status == .awaitingApproval }.count
        }
    }

    /// Beside the Mac picker: how the phone reaches it ("Connected over Tailscale"), else its state.
    var pickerNote: String {
        switch routeKind {
        case .tailnet: return "Connected over Tailscale"
        case .relay: return "Connected through the relay"
        case .direct: return "Connected directly"
        case .some: return "Connected on this network"
        case nil: return stateBadge
        }
    }
}

/// Where a new-chat sheet opens: a project, or none (it asks).
struct NewChatTarget: Identifiable {
    let id = UUID()
    let projectId: String?
}

/// A thread (Calm list row, Calm redesign 3): its status mark (a small spinner while a turn runs, a
/// 6 pt warning dot while it waits for approval), the title 15/500, how long ago it moved in
/// tertiary, and its card's state in footnote, in the warning colour when the card needs you.
struct ThreadRow: View {
    let thread: ThreadSummary

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.s3) {
            status
                .frame(width: Self.markWidth, height: Theme.Space.s5)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
                    Text(thread.title.isEmpty ? "New chat" : thread.title)
                        .font(Theme.Typeface.body.weight(.medium))
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(Self.relative(thread.updatedAt))
                        .font(Theme.Typeface.sm)
                        .foregroundStyle(Theme.textTertiary)
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize()
                }
                if let card = thread.card {
                    HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s1_5) {
                        Icon(card.attention == nil ? .card : .warning, size: .sm)
                        Text(card.attention.map { "Card · \($0)" } ?? "Card · \(card.column.replacingOccurrences(of: "_", with: " "))")
                            .lineLimit(2)
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(card.attention == nil ? Theme.textTertiary : Theme.status(.warning).fg)
                }
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Self.verticalPadding)
        .frame(minHeight: Self.minHeight, alignment: .leading)
        .contentShape(Rectangle())
    }

    private static let markWidth = Theme.Size.statusMark
    private static let verticalPadding = Theme.Size.threadRowInset
    private static let minHeight = Theme.Size.threadRow
    /// Where the rule between two rows starts: under the title, past the mark.
    static let dividerInset = Theme.Space.s4 + markWidth + Theme.Space.s3

    @ViewBuilder private var status: some View {
        switch thread.status {
        case .running:
            Spinner(tone: .running).accessibilityLabel("Running")
        case .awaitingApproval:
            Circle()
                .fill(Theme.warningSolid)
                .frame(width: Theme.Size.pillDot, height: Theme.Size.pillDot)
                .accessibilityLabel("Waiting for approval")
        case .idle, .other:
            Color.clear.accessibilityHidden(true)
        }
    }

    static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static func relative(_ text: String) -> String {
        guard let date = iso.date(from: text) ?? ISO8601DateFormatter().date(from: text) else { return "" }
        return date.formatted(.relative(presentation: .named))
    }
}
