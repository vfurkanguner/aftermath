import AftermathDesign
import AftermathKit
import SwiftUI

/// A new bot on its way: this turns into its conversation, where it says hello and asks for the rest.
struct NewBotView: View {
    let host: HostModel
    let onMade: (String) -> Void
    @State private var asker = BotAsker()
    @State private var options = ChatOptionsLoader()
    @Environment(\.dismiss) private var dismiss

    /// The agent it would run on, while no one is signed in to it there.
    private var signedOut: String? {
        guard let o = options.options, o.account(for: o.initialChoice)?.status == "needs-login" else { return nil }
        return o.agent(o.initialChoice.agent)?.label ?? "your agent"
    }
    private var can: Bool { options.options != nil && signedOut == nil && host.isConnected }
    private var only: String? { host.projects.count == 1 ? host.projects[0].id : nil }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                CircleButton(.close, label: "Close") { dismiss() }
                    .disabled(asker.busy)
                    .accessibilityIdentifier("new-bot-close")
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s1_5)
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s4) {
                    BotAvatar(look: BotLook(shape: "bowls", hue: 162), side: Theme.Size.touch, grey: true)
                    Text(host.projects.count > 1 ? "Hi! I am your new bot. Which project will I work in?" : "Hi! I am your new bot.")
                        .messageFont()
                        .foregroundStyle(Theme.text)
                    if let error = asker.failure ?? options.error {
                        InlineNotice(text: error, tone: .danger)
                    } else if !host.isConnected {
                        InlineNotice(text: host.stateText)
                    } else if let signedOut {
                        InlineNotice(text: "Sign in to \(signedOut) on \(host.name) first.")
                    } else if host.projects.isEmpty {
                        InlineNotice(text: "Add a project on \(host.name) first.")
                    }
                    if host.projects.count > 1 {
                        projects
                    } else if let only, asker.failure != nil {
                        SecondaryButton("Try again", icon: .refresh, size: .small) { make(only) }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s5)
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .onAppear {
            options.load(host)
            if let only, can { make(only) }
        }
        .onChange(of: host.isConnected) { _, connected in if connected, options.options == nil { options.load(host) } }
        .onChange(of: can) { _, can in if let only, can { make(only) } }
        .interactiveDismissDisabled(asker.busy)
    }

    private var projects: some View {
        RowGroup {
            ForEach(Array(host.projects.enumerated()), id: \.element.id) { i, project in
                if i > 0 { RowDivider() }
                Button { make(project.id) } label: { ListRow(icon: .folder, title: project.label) {} }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("new-bot-project-\(project.id)")
            }
        }
        .disabled(asker.busy || !can)
    }

    private func make(_ projectId: String) {
        guard let choice = options.options?.initialChoice else { return }
        // One that has no name yet is still the new one.
        let waits = host.bots?.first { $0.owner == nil && $0.step == .name && $0.projectId == projectId }
        asker.run {
            let id: String
            if let waits { id = waits.threadId } else { id = try await host.connection.connectedClient().createBot(projectId: projectId, choice: choice) }
            dismiss()
            onMade(id)
        }
    }
}
