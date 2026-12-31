import AftermathDesign
import AftermathKit
import SwiftUI

/// The bottom of a thread: what waits or runs, then the composer. While the agent asks a question the
/// composer gives way: the question card is the place to answer.
struct ComposerBar: View {
    let host: HostModel
    let model: ThreadModel
    let options: NewChatOptions?
    let projectName: String?
    /// Whose conversation it is, when a bot's.
    var bot: Bot?
    /// Voice mode or the camera covers the thread (it stays followed meanwhile).
    @Binding var covered: Bool
    @FocusState private var focused: Bool
    @State private var sheet: Sheet?
    @State private var voice = false
    /// The mode just picked, shown until the host's thread reports it.
    @State private var pickedMode: ChatMode?
    /// Mode calls on their way, and the latest one's number: only its failure undoes the pick.
    @State private var modeCalls = 0
    @State private var latestModeCall = 0
    @State private var dictation = Dictation()
    @State private var jobsOpen = false
    @Environment(\.showToast) private var showToast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum Sheet: Identifiable {
        case mode, model
        var id: Self { self }
    }

    var summary: ThreadSummary? { host.thread(model.threadId) }

    var agent: ThreadAgent { ThreadAgent(summary: summary, options: options, mode: pickedMode ?? summary?.permissionMode, owner: host.paired.owner) }

    /// AFT-539: the desktop composer's suggested next message (`composerSuggestion`), offered while
    /// the input is empty; the owner's first keystroke hides it. Reads scalar `ThreadModel` fields
    /// instead of `model.view` so 30 Hz text deltas never invalidate `ComposerBar`.
    var suggestion: String? {
        guard empty, host.suggestNext else { return nil }
        if model.turnRunning || summary?.status == .running { return nil }
        return model.suggestedPrompt
    }

    /// While a bot is set up the words are its name, or about its job.
    private var step: (hint: String, call: (String) -> BotCall)? {
        guard let bot, bot.owner == nil, !bot.isSetUp, !model.turnRunning else { return nil }
        switch bot.step {
        case .name: return ("Or type a name", { .name($0) })
        case .look, .job: return ("Tell \(bot.name) what to do", { .tell($0) })
        case .connect, .tried: return ("Or tell me what to change", { .tell($0) })
        default: return ("Message \(bot.title)", { .tell($0) })
        }
    }

    var empty: Bool { model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && model.tray.items.isEmpty }

    var body: some View {
        @Bindable var model = model
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            if let cloud = host.cloud {
                CloudNotice(host: host, cloud: cloud)
                    .padding(.horizontal, Theme.Space.s2)
            } else if host.reach != .ready {
                HStack(spacing: Theme.Space.s3) {
                    StateShape(.working)
                    Text("Connecting to \(host.name)")
                }
                .messageFont(.worked, weight: .semibold)
                .foregroundStyle(Theme.textSecondary)
                .padding(.horizontal, Theme.Space.s2)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("composer-connecting")
            } else if host.updateNeeded != nil || host.state == .unpaired {
                InlineNotice(text: host.stateText)
            }
            if let error = model.actionError {
                InlineNotice(text: error, tone: .danger) { model.clearActionError() }
                    .accessibilityIdentifier("composer-error")
            }
            if let error = model.tray.error { InlineNotice(text: error) { model.tray.clearError() } }
            if let notice = model.tray.secretNotice { InlineNotice(text: notice) }
            if !model.questionOpen, let suggestion, !dictation.on {
                SuggestionChip(text: suggestion) {
                    model.draft = suggestion
                    focused = true
                }
            }
            if dictation.denied {
                MicOffCard { dictation.denied = false }
            } else if !model.writingInCard {
                composer(draft: $model.draft)
            }
        }
        .padding(.horizontal, Theme.Size.composerSide)
        .padding(.top, Theme.Space.s2)
        .padding(.bottom, Theme.Space.s2)
        .background(Theme.bg.ignoresSafeArea(edges: .bottom))
        .themeAnimation(Theme.Motion.spring, value: dictation.on)
        .sheet(item: $sheet) { which in
            switch which {
            case .mode: ModeSheet(agent: agent) { setMode($0) }
            case .model: ModelSheet(options: options, agent: summary?.agent, model: summary?.model, effort: summary?.effort) { change in setModel(change) }
            }
        }
        .fullScreenCover(isPresented: $voice, onDismiss: { covered = false }) {
            VoiceView(host: host, model: model, agentName: agent.name)
        }
        .onChange(of: summary?.permissionMode) {
            // The host's mode arrived: it is the truth once it is the one picked, or nothing is pending.
            if summary?.permissionMode == pickedMode || modeCalls == 0 { pickedMode = nil }
        }
        .onChange(of: model.draft) { dictation.edited() }
        .onChange(of: ComposerCommands.query(model.draft) != nil) { _, open in
            if open { model.loadCommands(on: host.connection) }
        }
        .onChange(of: dictation.on) { _, on in model.dictating = on }
        // The question takes the composer's place, and a picker open over it goes with it.
        .onChange(of: model.questionOpen) { _, open in
            if open { dictation.done() }
            if open, !voice { covered = false }
        }
        // The field went away: nothing is heard that can't be seen.
        .onChange(of: model.writingInCard) { _, writing in if writing { dictation.done() } }
        // "Custom": its name is typed here.
        .onChange(of: model.bot.naming) { focused = true }
        .onDisappear { dictation.done() }
    }

    // MARK: what waits and runs

    private var jobs: [BackgroundJob] { summary?.backgroundJobs.filter(\.isRunning) ?? [] }
    private var queue: [QueuedMessage] { summary?.queue ?? [] }

    @ViewBuilder private var rim: some View {
        if !jobs.isEmpty { jobsRim }
        if !queue.isEmpty { QueueList(queue: queue, paused: summary?.queuePaused, host: host, model: model) }
    }

    @ViewBuilder private var jobsRim: some View {
        Button {
            withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { jobsOpen.toggle() }
        } label: {
            HStack(spacing: Theme.Space.s3) {
                StateShape(.working)
                Text(jobs.count == 1 ? "1 running in the background" : "\(jobs.count) running in the background")
                    .messageFont(.sub, weight: .semibold)
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Icon(.chevronDown, size: .sm).foregroundStyle(Theme.textTertiary).rotationEffect(.degrees(jobsOpen ? 0 : 180))
            }
            .padding(.horizontal, Theme.Space.s5)
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(jobsOpen ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("background-jobs")
        if jobsOpen {
            ForEach(jobs) { job in
                HStack(spacing: Theme.Space.s3) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(job.name).messageFont(.sub, weight: .semibold).foregroundStyle(Theme.text)
                        if let note = job.note, !note.isEmpty { Text(note).messageFont(.meta).foregroundStyle(Theme.textTertiary) }
                    }
                    .lineLimit(1)
                    Spacer(minLength: 0)
                    Button("Stop") {
                        model.stopJob(job.id, on: host.connection)
                    }
                    .font(Theme.Typeface.md.weight(.semibold))
                    .foregroundStyle(Theme.status(.danger).fg)
                    .buttonStyle(.plain)
                    .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                    .disabled(!host.isConnected)
                    .accessibilityLabel("Stop \(job.name)")
                    .accessibilityIdentifier("job-stop-\(job.id)")
                }
                .padding(.leading, Theme.Space.s5 + Theme.Size.state + Theme.Space.s3)
                .padding(.trailing, Theme.Space.s4)
            }
        }
    }

    // MARK: the box

    /// AFT-587: the "/" menu's rows while the draft is a "/" and a command name.
    private var commandMatches: [ComposerCommand] {
        guard let q = ComposerCommands.query(model.draft) else { return [] }
        return ComposerCommands.filter(model.commands, query: q)
    }

    private func composer(draft: Binding<String>) -> some View {
        let queues = model.queues(summary)
        let agent = agent
        return ComposerCard(rimmed: !jobs.isEmpty || !queue.isEmpty, dictating: dictation.on) {
            rim
        } content: {
            if model.questionOpen {
                WaitRow(stopping: model.stopping || !host.isConnected) { model.stopTurn(on: host.connection) }
            } else {
                if !commandMatches.isEmpty {
                    CommandMenu(items: commandMatches) { picked in
                        draft.wrappedValue = ComposerCommands.complete(picked)
                        focused = true
                    }
                }
                if !model.tray.items.isEmpty {
                    AttachmentStrip(items: model.tray.items, failures: model.tray.failures, locked: model.sending) { model.tray.remove($0, on: host.connection) }
                        .padding(.horizontal, Theme.Space.s4)
                        .padding(.vertical, Theme.Space.s2)
                }
                MessageField(placeholder: dictation.on ? "Listening" : step?.hint ?? (queues ? "Queue a message" : "Message \(bot?.title ?? agent.shortName)"), text: draft, focused: $focused, finder: dictation.field)
                if let listener = dictation.listener {
                    DictationRow(listener: listener, startedAt: dictation.startedAt, sendLabel: queues ? "Queue" : "Send", canSend: sendable) {
                        dictation.cancel()
                    } done: {
                        dictation.done()
                        focused = true
                    } send: {
                        dictation.done()
                        send()
                    }
                } else {
                    HStack(spacing: Theme.Space.s1) {
                        if step == nil { AttachMenu(to: model.tray, covered: $covered) }
                        if step == nil, let mode = agent.mode {
                            ModeButton(mode: mode, open: agent.canChange && host.isConnected ? { sheet = .mode } : nil)
                        }
                        Spacer(minLength: Theme.Space.s1)
                        if step == nil, let name = agent.model {
                            let open: (() -> Void)? = host.paired.owner && host.isConnected && options != nil ? { sheet = .model } : nil
                            ModelButton(agent: summary?.agent, model: name, effort: agent.effort, open: open)
                        }
                        if VoiceSupport.available {
                            MicButton { dictation.start(draft) { showToast($0) } }
                                .disabled(model.sending)
                        }
                        mainButton(queues: queues)
                    }
                    .padding(.leading, Theme.Space.s1_5)
                    .padding(.trailing, Theme.Space.s1_5)
                }
            }
        }
    }

    private var sendable: Bool { !empty && !model.sending && model.tray.preparing == 0 && canSend && (step == nil || host.isConnected && !model.bot.busy) }

    /// One round button: Stop while a turn runs and nothing is written, Send or Queue once something
    /// is, and voice mode when the thread is idle and the field empty.
    @ViewBuilder private func mainButton(queues: Bool) -> some View {
        if model.turnRunning, empty {
            RoundAction(icon: .stop, label: "Stop", destructive: true) { model.stopTurn(on: host.connection) }
                .disabled(model.stopping || !host.isConnected)
                .accessibilityIdentifier("composer-stop")
        } else if empty, !queues, !model.sending, host.isConnected, VoiceSupport.available, step == nil {
            RoundAction(icon: .waveform, label: "Voice") {
                covered = true
                voice = true
            }
            .accessibilityIdentifier("composer-voice")
        } else {
            RoundAction(icon: .arrowUp, label: queues ? "Queue" : "Send", busy: model.sending || step != nil && model.bot.busy) { send() }
                .disabled(!sendable)
                .accessibilityIdentifier("composer-send")
        }
    }

    /// Away, words still go: they wait for the Mac. Files need it.
    private var canSend: Bool {
        host.isConnected || (host.reach != .ready || host.updateNeeded == nil && host.state != .unpaired) && model.tray.items.isEmpty
    }

    private func send() {
        // Files go as any message does: the bot talks on with them.
        if let bot, let step, model.tray.items.isEmpty {
            let text = model.draft
            model.bot.ask(bot, step.call(text), on: host) { if model.draft == text { model.draft = "" } }
        } else if host.isConnected {
            model.send(on: host.connection, summary: summary)
        } else {
            host.outbox.add(model.draft.trimmingCharacters(in: .whitespacesAndNewlines), threadId: model.threadId)
            model.draft = ""
            host.wake()
        }
    }

    // MARK: who and how

    private func setModel(_ change: ModelSheet.Change) {
        let connection = host.connection
        let id = model.threadId
        let effortBefore = summary?.effort
        let same = change.agent == summary?.agent && change.model == summary?.model
        Task {
            do {
                if !same { try await connection.perform(.setAgent(threadId: id, agent: change.agent, model: change.model)) }
                if change.effort != effortBefore || !same { try await connection.perform(.setEffort(threadId: id, effort: change.effort)) }
            } catch { showToast(ThreadModel.words(error)) }
        }
    }

    private func setMode(_ mode: ChatMode) {
        guard mode != (pickedMode ?? summary?.permissionMode) else { return }
        pickedMode = mode
        latestModeCall += 1
        let call = latestModeCall
        modeCalls += 1
        let connection = host.connection
        let id = model.threadId
        Task {
            do {
                try await connection.perform(.setMode(threadId: id, mode: mode))
                modeCalls -= 1
                // Its thread may already show it (no change left to clear the pick on).
                if modeCalls == 0, summary?.permissionMode == pickedMode { pickedMode = nil }
            } catch {
                modeCalls -= 1
                if call == latestModeCall { pickedMode = nil }
                showToast(ThreadModel.words(error))
            }
        }
    }
}

/// While a question waits: a star, "Waiting for you" and Stop.
private struct WaitRow: View {
    let stopping: Bool
    let stop: () -> Void

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            StateShape(.needsYou)
            Text("Waiting for you")
                .messageFont(.step, weight: .medium)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
            Spacer(minLength: Theme.Space.s2)
            RoundAction(icon: .stop, label: "Stop", destructive: true, action: stop)
                .disabled(stopping)
                .accessibilityIdentifier("composer-stop")
        }
        .padding(.leading, Theme.Space.s5)
        .padding(.trailing, Theme.Space.s1_5)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer-wait")
    }
}

/// The suggested next message over the composer. A tap puts it in the field; nothing is sent.
struct SuggestionChip: View {
    let text: String
    let fill: () -> Void

    var body: some View {
        Button(action: fill) {
            HStack(spacing: Theme.Space.s2) {
                Icon(.suggestion, size: .sm).foregroundStyle(Theme.textTertiary)
                Text(text).lineLimit(2).multilineTextAlignment(.leading)
            }
            .messageFont(.sub, weight: .semibold)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s2)
            .frame(minHeight: Theme.Size.touch)
            .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Size.touch / 2, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.leading, Theme.Space.s2)
        .accessibilityLabel("Suggested: \(text)")
        .accessibilityHint("Puts it in the message field")
        .accessibilityIdentifier("composer-suggestion")
    }
}

/// The thread's queue on the composer's rim: "Next" and the words, each with its ×. When it waits
/// after a stop, one line says so and sends it.
private struct QueueList: View {
    let queue: [QueuedMessage]
    let paused: String?
    let host: HostModel
    let model: ThreadModel

    var body: some View {
        VStack(spacing: 0) {
            if let paused {
                HStack(spacing: Theme.Space.s2) {
                    Text(why(paused)).messageFont(.sub).foregroundStyle(Theme.textTertiary)
                    Spacer(minLength: Theme.Space.s2)
                    Button("Send now") { model.sendQueuedNow(on: host.connection) }
                        .font(Theme.Typeface.md.weight(.bold))
                        .foregroundStyle(Theme.text)
                        .buttonStyle(.plain)
                        .frame(minHeight: Theme.Size.touch)
                        .contentShape(Rectangle())
                        .disabled(!host.isConnected)
                        .accessibilityIdentifier("queue-send-now")
                }
                .padding(.horizontal, Theme.Space.s5)
            }
            ForEach(Array(queue.enumerated()), id: \.element.id) { i, q in
                HStack(spacing: Theme.Space.s2) {
                    if i == 0 { Text("Next").messageFont(.sub).foregroundStyle(Theme.textTertiary) }
                    Text(q.text).messageFont(.sub, weight: .semibold).foregroundStyle(Theme.text).lineLimit(1)
                    Spacer(minLength: 0)
                    IconButton(.close, label: "Remove queued message", size: .sm) { model.removeQueued(q.id, on: host.connection) }
                        .disabled(!host.isConnected)
                        .accessibilityIdentifier("queue-remove-\(q.id)")
                }
                .padding(.leading, Theme.Space.s5)
                .padding(.trailing, Theme.Space.s1)
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Queued: \(q.text)")
                .accessibilityIdentifier("queued-\(q.id)")
            }
        }
    }

    private func why(_ reason: String) -> String {
        switch reason {
        case "failed": return "Waiting, the last turn failed"
        case "interrupted": return "Waiting since you stopped"
        default: return "Not sent yet"
        }
    }
}

/// AFT-587: the "/" menu above the field: the chat's commands grouped by where they come from,
/// each with its argument hint and description. A tap puts `/name ` in the field for its arguments.
private struct CommandMenu: View {
    let items: [ComposerCommand]
    let onPick: (ComposerCommand) -> Void

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { i, c in
                    if i == 0 || items[i - 1].source != c.source {
                        Text(ComposerCommands.label(of: c.source))
                            .font(Theme.Typeface.base)
                            .foregroundStyle(Theme.textTertiary)
                            .padding(.top, Theme.Space.s2)
                            .accessibilityAddTraits(.isHeader)
                    }
                    Button { onPick(c) } label: {
                        VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                            HStack(spacing: Theme.Space.s1) {
                                Text("/\(c.name)").font(Theme.Typeface.callout.monospaced()).foregroundStyle(Theme.text)
                                if !c.argumentHint.isEmpty {
                                    Text(c.argumentHint).font(Theme.Typeface.base.monospaced()).foregroundStyle(Theme.textTertiary)
                                }
                            }
                            if !c.description.isEmpty {
                                Text(c.description).font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary).lineLimit(1)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("command-option-\(c.name)")
                }
            }
            .padding(.horizontal, Theme.Space.s5)
        }
        .frame(maxHeight: Theme.Size.menuBox)
        .accessibilityIdentifier("command-menu")
    }
}
