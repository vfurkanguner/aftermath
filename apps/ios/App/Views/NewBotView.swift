import AftermathDesign
import AftermathKit
import SwiftUI

/// A new bot, before it has a job: the rest is worked out in the conversation this turns into.
struct NewBotView: View {
    let host: HostModel
    let onMade: (String) -> Void
    @State private var asker = BotAsker()
    @State private var options = ChatOptionsLoader()
    @State private var job = ""
    @State private var projectId: String?
    @State private var picking = false
    @State private var dictation = Dictation()
    @State private var dictationError: String?
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss

    private static let hero: [(BotLook, CGFloat)] = [
        (BotLook(shape: "arcs", hue: 52), Theme.Size.botHeroSide), (BotLook(shape: "bowls", hue: 162), Theme.Size.botHero), (BotLook(shape: "blades", hue: 256), Theme.Size.botHeroSide),
    ]

    private var project: Project? { host.projects.first { $0.id == projectId } ?? host.projects.first }
    /// The agent it would run on, while no one is signed in to it there.
    private var signedOut: String? {
        guard let o = options.options, o.account(for: o.initialChoice)?.status == "needs-login" else { return nil }
        return o.agent(o.initialChoice.agent)?.label ?? "your agent"
    }
    private var words: String { job.trimmingCharacters(in: .whitespacesAndNewlines) }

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
                VStack(spacing: 0) {
                    HStack(alignment: .bottom, spacing: Theme.Space.s3) {
                        ForEach(Self.hero, id: \.0) { BotAvatar(look: $0.0, side: $0.1) }
                    }
                    .padding(.top, Theme.Space.s8)
                    Text("Give a bot one job")
                        .font(Theme.Typeface.display)
                        .foregroundStyle(Theme.text)
                        .padding(.top, Theme.Space.s6)
                        .accessibilityAddTraits(.isHeader)
                    Text("It does it on its own and tells you here").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
                    card.padding(.top, Theme.Space.s5)
                }
                .multilineTextAlignment(.center)
                .padding(.horizontal, Theme.Layout.screenEdge)
            }
            .scrollDismissesKeyboard(.interactively)
            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                if let error = asker.failure ?? dictationError ?? options.error {
                    InlineNotice(text: error, tone: .danger)
                } else if !host.isConnected {
                    InlineNotice(text: host.stateText)
                } else if let signedOut {
                    InlineNotice(text: "Sign in to \(signedOut) on \(host.name) first.")
                }
                PrimaryButton("Send", fullWidth: true) { send() }
                    .disabled(asker.busy || words.isEmpty || project == nil || options.options == nil || signedOut != nil || !host.isConnected)
                    .accessibilityIdentifier("new-bot-send")
            }
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s3)
        }
        .background(Theme.bg.ignoresSafeArea())
        .sheet(isPresented: $picking) {
            BotProjects(host: host, selected: project?.id) { projectId = $0 }
        }
        .onAppear { options.load(host) }
        .onChange(of: host.isConnected) { _, connected in if connected, options.options == nil { options.load(host) } }
        .onChange(of: job) {
            if job.count > 4000 { job = String(job.prefix(4000)) }
            dictation.edited()
        }
        .onDisappear { dictation.done() }
        .interactiveDismissDisabled(asker.busy)
    }

    /// The job, and the project it is in.
    @ViewBuilder private var card: some View {
        if dictation.denied { MicOffCard { dictation.denied = false } }
        ComposerCard(dictating: dictation.on) {
            MessageField(placeholder: dictation.on ? "Listening" : "What should it do?", text: $job, lines: 3 ... 10, identifier: "new-bot-job", focused: $focused, finder: dictation.field)
                .multilineTextAlignment(.leading)
            if let listener = dictation.listener {
                DictationRow(listener: listener, startedAt: dictation.startedAt, sendLabel: "Send", canSend: false) {
                    dictation.cancel()
                } done: {
                    dictation.done()
                } send: {}
            } else {
                HStack(spacing: Theme.Space.s1) {
                    Button { picking = true } label: {
                        HStack(spacing: Theme.Space.s2) {
                            Icon(.folder, size: .sm)
                            Text(project?.label ?? "Add a project on \(host.name) first").font(Theme.Typeface.md).lineLimit(1)
                        }
                        .foregroundStyle(Theme.textTertiary)
                        .frame(minHeight: Theme.Size.touch)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(host.projects.count < 2)
                    .accessibilityIdentifier("new-bot-project")
                    Spacer(minLength: Theme.Space.s1)
                    if VoiceSupport.available {
                        MicButton { dictation.start($job) { dictationError = $0 } }.disabled(asker.busy)
                    }
                }
                .padding(.leading, Theme.Space.s5)
                .padding(.trailing, Theme.Space.s1_5)
            }
        }
    }

    private func send() {
        guard let project, let choice = options.options?.initialChoice else { return }
        dictation.done()
        asker.run {
            let id = try await host.connection.connectedClient().createBot(job: words, projectId: project.id, choice: choice)
            dismiss()
            onMade(id)
        }
    }
}

private struct BotProjects: View {
    let host: HostModel
    let selected: String?
    let pick: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        FittedSheet {
            SheetHeader("Project", identifier: "new-bot-project-close") { dismiss() }
            RowGroup(fill: Theme.hover) {
                ForEach(Array(host.projects.enumerated()), id: \.element.id) { i, project in
                    if i > 0 { RowDivider() }
                    Button {
                        pick(project.id)
                        dismiss()
                    } label: {
                        ListRow(icon: .folder, title: project.label) { if project.id == selected { Icon(.check).foregroundStyle(Theme.text) } }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(project.id == selected ? .isSelected : [])
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s3)
        }
    }
}
