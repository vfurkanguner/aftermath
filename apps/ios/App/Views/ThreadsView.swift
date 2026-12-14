import AftermathDesign
import AftermathKit
import SwiftUI

/// A host's threads (spec §7.3): by project, approvals first then newest; running turns spin, a
/// thread waiting for approval has a warning dot.
struct ThreadsView: View {
    let host: HostModel
    /// The new-chat sheet, open for a project (nil: it asks for one).
    @State private var newChat: NewChatTarget?
    @State private var opened: OpenedThread?

    var body: some View {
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
                } else {
                    ScrollView {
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
                                            if i > 0 { RowDivider() }
                                            NavigationLink {
                                                ThreadScreen(host: host, threadId: thread.id)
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
                        .padding(Theme.Space.s4)
                    }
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
                .padding(Theme.Space.s4)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .themedScreen()
        .navigationTitle(host.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                NavigationLink {
                    BoardView(host: host)
                } label: {
                    ToolbarLabel("Board", icon: .board)
                }
                .disabled(host.projects.isEmpty)
                .accessibilityIdentifier("board-button")
            }
            ToolbarItem(placement: .topBarTrailing) {
                SettingsButton()
            }
            if host.offersNewChat {
                ToolbarItem(placement: .topBarTrailing) {
                    // One project: that one; several: the sheet asks first.
                    NewChatButton { newChat = NewChatTarget(projectId: host.projects.count == 1 ? host.projects.first?.id : nil) }
                }
            }
        }
        .sheet(item: $newChat) { target in
            NewChatSheet(hosts: [host], host: host, projectId: target.projectId) { opened = $0 }
        }
        .navigationDestination(item: $opened) { o in
            ThreadScreen(host: host, threadId: o.threadId, unsent: o.unsent, unsentError: o.unsentError)
        }
        .safeAreaInset(edge: .bottom) {
            if host.workspace != nil, !host.isConnected {
                StatusBadge(text: host.stateText, tone: host.stateTone, icon: host.stateIcon, live: host.state == .connecting)
                    .padding(Theme.Space.s2)
            }
        }
        .refreshable { host.reconnect() }
    }
}

/// Where a new-chat sheet opens: a project, or none (it asks).
struct NewChatTarget: Identifiable {
    let id = UUID()
    let projectId: String?
}

/// A thread: its status (a spinner while a turn runs, a warning dot while it waits for approval),
/// its title, its card's state when it has one, and how long ago it moved.
struct ThreadRow: View {
    let thread: ThreadSummary

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.s3) {
            status
                .frame(width: Theme.Space.s4, height: Theme.Space.s5)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
                    Text(thread.title.isEmpty ? "New chat" : thread.title)
                        .font(Theme.Typeface.body)
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                    Spacer(minLength: Theme.Space.s2)
                    Text(Self.relative(thread.updatedAt))
                        .font(Theme.Typeface.sm)
                        .foregroundStyle(Theme.textMuted)
                        .monospacedDigit()
                }
                if let card = thread.card {
                    HStack(spacing: Theme.Space.s1) {
                        Icon(card.attention == nil ? .card : .warning, size: .sm)
                        Text(card.attention.map { "Card · \($0)" } ?? "Card · \(card.column.replacingOccurrences(of: "_", with: " "))")
                            .lineLimit(1)
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(card.attention == nil ? Theme.textMuted : Theme.status(.warning).fg)
                }
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s3)
        .frame(minHeight: Theme.Size.touch)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var status: some View {
        switch thread.status {
        case .running:
            Spinner(tone: .running).accessibilityLabel("Running")
        case .awaitingApproval:
            StatusDot(tone: .warning, label: "Waiting for approval")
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
