import AftermathKit
import SwiftUI

/// A host's threads (spec §7.3): by project, approvals first then newest; running turns spin, a
/// thread waiting for approval has an orange dot.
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
                    ContentUnavailableView("No threads", systemImage: "bubble.left.and.bubble.right", description: Text("Threads you start on \(host.name) show up here."))
                } else {
                    List {
                        ForEach(sections) { section in
                            Section {
                                ForEach(section.threads) { thread in
                                    NavigationLink {
                                        ThreadScreen(host: host, threadId: thread.id)
                                    } label: {
                                        ThreadRow(thread: thread)
                                    }
                                    .accessibilityIdentifier("thread-\(thread.id)")
                                }
                            } header: {
                                HStack {
                                    Text(section.project.name)
                                    Spacer()
                                    if host.offersNewChat {
                                        Button { newChat = NewChatTarget(projectId: section.project.id) } label: {
                                            Image(systemName: "square.and.pencil")
                                        }
                                        .accessibilityLabel("New chat in \(section.project.name)")
                                        .accessibilityIdentifier("new-chat-in-\(section.project.id)")
                                    }
                                }
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            } else if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                    .padding()
            } else {
                VStack(spacing: 12) {
                    if host.isConnected || host.state == .connecting {
                        ProgressView()
                    }
                    Text(host.workspaceError ?? host.stateText)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("threads-state")
                }
                .padding()
            }
        }
        .navigationTitle(host.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                NavigationLink {
                    BoardView(host: host)
                } label: {
                    Label("Board", systemImage: "rectangle.split.3x1")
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
                Text(host.stateText)
                    .font(.footnote)
                    .padding(8)
                    .frame(maxWidth: .infinity)
                    .background(.thinMaterial)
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

struct ThreadRow: View {
    let thread: ThreadSummary

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(thread.title.isEmpty ? "New chat" : thread.title)
                    .lineLimit(2)
                if let card = thread.card {
                    Text(card.attention.map { "Card · \($0)" } ?? "Card · \(card.column.replacingOccurrences(of: "_", with: " "))")
                        .font(.caption)
                        .foregroundStyle(card.attention == nil ? Color.secondary : Color.orange)
                }
                Text(Self.relative(thread.updatedAt))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            Spacer(minLength: 0)
            switch thread.status {
            case .running:
                ProgressView().accessibilityLabel("Running")
            case .awaitingApproval:
                Circle().fill(.orange).frame(width: 10, height: 10).accessibilityLabel("Waiting for approval")
            case .idle, .other:
                EmptyView()
            }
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
