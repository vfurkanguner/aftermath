import AftermathDesign
import AftermathKit
import SwiftUI

/// The bottom of a thread (spec §7.3; Calm 4, 4b, 4c): messages waiting in the queue, then the
/// glass composer: the field, then one mode chip, the mic (dictation), Stop while a turn runs, and
/// Send (the queue glyph while a turn runs; the voice button while idle and empty). While Claude
/// asks a question the composer gives way to a wait bar: the question card is the place to answer.
///
/// No + attach: a thread's send carries text only (`Composer.send`).
struct ComposerBar: View {
    let host: HostModel
    let model: ThreadModel
    let options: NewChatOptions?
    let projectName: String?
    /// Voice mode is open (ThreadScreen keeps following the thread while it is).
    @Binding var voiceOpen: Bool
    @FocusState private var focused: Bool
    @State private var showMode = false
    /// The mode just picked, shown until the host's thread reports it.
    @State private var pickedMode: ChatMode?
    /// Mode calls on their way, and the latest one's number: only its failure undoes the pick.
    @State private var modeCalls = 0
    @State private var latestModeCall = 0
    @State private var dictationTask: Task<Void, Never>?
    @State private var dictation: SpeechListener?
    /// The draft when dictation started: heard words go after it.
    @State private var dictationBase = ""
    @Environment(\.showToast) private var showToast

    var summary: ThreadSummary? { host.thread(model.threadId) }

    var agent: ThreadAgent { ThreadAgent(summary: summary, options: options, mode: pickedMode ?? summary?.permissionMode, owner: host.paired.owner) }

    /// AFT-539: the desktop composer's suggested next message (`composerSuggestion`), offered while
    /// the input is empty; the owner's first keystroke hides it.
    var suggestion: String? {
        guard model.draft.isEmpty else { return nil }
        let running = model.turnRunning || summary?.status == .running
        return model.view.composerSuggestion(enabled: host.suggestNext, running: running)
    }

    /// A question from Claude waits for its answer in the last turn.
    var questionOpen: Bool {
        guard let turn = model.view.turns.last else { return false }
        return turn.parts.contains { part in
            if case let .approval(a) = part { return a.isQuestion && turn.isAnswerable(a) }
            return false
        }
    }

    var empty: Bool { model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        @Bindable var model = model
        let queues = model.queues(summary)
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            if !host.isConnected {
                StatusBadge(text: host.stateText, tone: host.stateTone, icon: host.stateIcon, live: host.state == .connecting, quiet: true)
                    .frame(maxWidth: .infinity)
            }
            if let error = model.actionError {
                InlineNotice(text: error) { model.clearActionError() }
                    .accessibilityIdentifier("composer-error")
            }
            QueueList(host: host, model: model)
            if questionOpen {
                WaitBar(stopping: model.stopping || !host.isConnected) { model.stopTurn(on: host.connection) }
            } else {
                if model.lastQueued {
                    HStack(spacing: Theme.Space.s1) {
                        Icon(.clock, size: .sm)
                        Text("Queued")
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textTertiary)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("composer-queued")
                }
                if let suggestion {
                    SuggestionChip(text: suggestion) {
                        model.draft = suggestion
                        focused = true
                    }
                }
                composer(queues: queues, draft: $model.draft)
            }
        }
        .padding(.horizontal, Theme.Size.composerSide)
        .padding(.vertical, Theme.Space.s2)
        .background(alignment: .top) {
            VStack(spacing: 0) {
                LinearGradient(colors: [Theme.bg.opacity(0), Theme.bg], startPoint: .top, endPoint: .bottom)
                    .frame(height: Theme.Size.composerFade)
                Theme.bg
            }
            .ignoresSafeArea(edges: .bottom)
        }
        .sheet(isPresented: $showMode) {
            ModeSheet(agent: agent) { setMode($0) }
        }
        .fullScreenCover(isPresented: $voiceOpen) {
            VoiceView(host: host, model: model, agentName: agent.name, projectName: projectName)
        }
        .onChange(of: summary?.permissionMode) {
            // The host's mode arrived: it is the truth once it is the one picked, or nothing is pending.
            if summary?.permissionMode == pickedMode || modeCalls == 0 { pickedMode = nil }
        }
        .onChange(of: dictation?.text) {
            guard let heard = dictation?.text, !heard.isEmpty else { return }
            model.draft = dictationBase.isEmpty ? heard : dictationBase + " " + heard
        }
        .onChange(of: ComposerCommands.query(model.draft) != nil) { _, open in
            if open { model.loadCommands(on: host.connection) }
        }
        .onDisappear { stopDictation() }
    }

    /// AFT-587: the "/" menu's rows while the draft is a "/" and a command name.
    var commandMatches: [ComposerCommand] {
        guard let q = ComposerCommands.query(model.draft) else { return [] }
        return ComposerCommands.filter(model.commands, query: q)
    }

    private func composer(queues: Bool, draft: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            if !commandMatches.isEmpty {
                CommandMenu(items: commandMatches) { picked in
                    draft.wrappedValue = ComposerCommands.complete(picked)
                    focused = true
                }
            }
            TextField(queues ? "Queue a message" : "Message", text: draft, axis: .vertical)
                .font(Theme.Typeface.callout)
                .foregroundStyle(Theme.text)
                .lineLimit(1 ... 6)
                .focused($focused)
                .padding(.horizontal, Theme.Space.s1)
                .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
                .contentShape(Rectangle())
                .accessibilityIdentifier("composer-input")
            HStack(spacing: Theme.Space.s2) {
                ModeChip(agent: agent) { showMode = true }
                    .disabled(!host.isConnected)
                Spacer(minLength: 0)
                if VoiceSupport.available {
                    micButton
                }
                if model.turnRunning {
                    Button { model.stopTurn(on: host.connection) } label: {
                        Icon(.stop, weight: .fill)
                            .foregroundStyle(Theme.status(.danger).fg)
                            .frame(width: Theme.Size.action, height: Theme.Size.action)
                            .background(Circle().fill(Theme.hover))
                            .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Stop")
                    .disabled(model.stopping || !host.isConnected)
                    .accessibilityIdentifier("composer-stop")
                }
                sendButton(queues: queues)
            }
        }
        .padding(.top, Theme.Space.s3)
        .padding(.leading, Theme.Space.s4)
        .padding(.trailing, Theme.Space.s2)
        .padding(.bottom, Theme.Space.s2)
        .calmGlass(in: RoundedRectangle(cornerRadius: Theme.Radius.sheet, style: .continuous))
    }

    @ViewBuilder private func sendButton(queues: Bool) -> some View {
        if empty, !queues, !model.sending, host.isConnected, VoiceSupport.available {
            // Idle and empty: Send becomes the voice button (Calm 4c).
            ComposerSendCircle(icon: .waveform, label: "Voice") {
                stopDictation()
                voiceOpen = true
            }
            .accessibilityIdentifier("composer-voice")
        } else {
            ComposerSendCircle(icon: queues ? .queue : .arrowUp, label: queues ? "Queue" : "Send", busy: model.sending) {
                stopDictation()
                model.send(on: host.connection, summary: summary)
            }
            .disabled(empty || model.sending || !host.isConnected)
            .accessibilityIdentifier("composer-send")
        }
    }

    private var micButton: some View {
        let on = dictation?.listening == true
        return Button { on ? stopDictation() : startDictation() } label: {
            Icon(.mic, weight: on ? .fill : .regular)
                .foregroundStyle(on ? Theme.text : Theme.textSecondary)
                .frame(width: Theme.Size.action, height: Theme.Size.action)
                .background(Circle().fill(on ? Theme.hover : Color.clear))
                .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(on ? "Stop dictation" : "Dictate")
        .accessibilityIdentifier("composer-mic")
    }

    private func startDictation() {
        dictationTask?.cancel()
        dictationTask = Task {
            let allowed = await VoiceSupport.authorize()
            guard !Task.isCancelled else { return }
            guard allowed else {
                showToast(VoiceSupport.deniedText)
                return
            }
            let listener = dictation ?? SpeechListener()
            dictationBase = model.draft.trimmingCharacters(in: .whitespacesAndNewlines)
            dictation = listener
            listener.start()
            if let failure = listener.failure { showToast(failure) }
        }
    }

    private func stopDictation() {
        dictationTask?.cancel()
        dictationTask = nil
        dictation?.stop()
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

/// The composer's send circle (Calm 4b): white with the primary's sheen and a dark glyph; the
/// `hover` circle with a muted glyph while disabled; a spinner while busy.
private struct ComposerSendCircle: View {
    let icon: IconName
    let label: String
    var busy = false
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Button(action: action) {
            ZStack {
                if isEnabled {
                    SheenFill(shape: Circle())
                } else {
                    Circle().fill(Theme.hover)
                }
                if busy {
                    ProgressView().controlSize(.small).tint(isEnabled ? Theme.onTint : Theme.iconMuted)
                } else {
                    Icon(icon).foregroundStyle(isEnabled ? Theme.onTint : Theme.iconMuted)
                }
            }
            .frame(width: Theme.Size.touch, height: Theme.Size.touch)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// While a question waits (Calm 4): the glass bar with a spinner, "Waiting for you" and Stop.
private struct WaitBar: View {
    let stopping: Bool
    let stop: () -> Void

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            Spinner(tone: .neutral)
            Text("Waiting for you")
                .font(Theme.Typeface.callout)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
            Spacer(minLength: Theme.Space.s2)
            Button(action: stop) {
                HStack(spacing: Theme.Space.s1_5) {
                    Icon(.stop, size: .sm)
                    Text("Stop")
                }
                .font(Theme.Typeface.callout.weight(.medium))
                .foregroundStyle(Theme.status(.danger).fg)
                .padding(.horizontal, Theme.Space.s4)
                .frame(minHeight: Theme.Size.touch)
                .background(Capsule().fill(Theme.hover))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(stopping)
            .accessibilityIdentifier("composer-stop")
        }
        .padding(.leading, Theme.Space.s4)
        .padding(.trailing, Theme.Space.s1_5)
        .padding(.vertical, Theme.Space.s1_5)
        .calmGlass(in: RoundedRectangle(cornerRadius: Theme.Radius.sheet, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer-wait")
    }
}

/// The suggested next message (AFT-539) as a tappable chip over the input: the AI glyph and the
/// words, at most two lines. A tap fills the input; nothing is sent.
struct SuggestionChip: View {
    let text: String
    let fill: () -> Void

    var body: some View {
        Button(action: fill) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s1_5) {
                Icon(.ai, size: .sm).foregroundStyle(Theme.textSecondary)
                Text(text)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
            .font(Theme.Typeface.base.weight(.medium))
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.s3)
            .padding(.vertical, Theme.Space.s2)
            .frame(minHeight: Theme.Size.touch)
            .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Suggested: \(text)")
        .accessibilityHint("Puts it in the message field")
        .accessibilityIdentifier("composer-suggestion")
    }
}

/// The thread's queue (`Thread.queue`, Calm Queue): when it waits for Send now, one line ("Stopped
/// · 1 message waiting") and "Send it"; each message an outlined bubble with its remove button.
struct QueueList: View {
    let host: HostModel
    let model: ThreadModel

    var body: some View {
        if let summary = host.thread(model.threadId), !summary.queue.isEmpty {
            VStack(alignment: .trailing, spacing: Theme.Space.s1_5) {
                if let paused = summary.queuePaused {
                    HStack(spacing: Theme.Space.s2) {
                        HStack(spacing: Theme.Space.s1_5) {
                            Icon(.pause, size: .sm)
                            Text(statusText(paused, count: summary.queue.count))
                        }
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textTertiary)
                        .accessibilityElement(children: .combine)
                        Spacer(minLength: Theme.Space.s2)
                        Button("Send it") { model.sendQueuedNow(on: host.connection) }
                            .buttonStyle(.text)
                            .frame(minHeight: Theme.Size.touch)
                            .accessibilityIdentifier("queue-send-now")
                    }
                    .padding(.horizontal, Theme.Space.s2)
                }
                ForEach(summary.queue) { q in
                    HStack(spacing: Theme.Space.s1) {
                        // An outlined bubble (Calm `.qmsg`): the user bubble's shape, no fill.
                        TrailingFraction {
                            Text(q.text).lineLimit(3)
                                .font(Theme.Typeface.body)
                                .foregroundStyle(Theme.text)
                                .padding(.horizontal, Theme.Space.s4)
                                .padding(.vertical, Theme.Space.s2)
                                .overlay(BubbleShape().stroke(Theme.hairlineStrong, lineWidth: Theme.hairline))
                        }
                        IconButton(.close, label: "Remove queued message", size: .sm) { model.removeQueued(q.id, on: host.connection) }
                            .accessibilityIdentifier("queue-remove-\(q.id)")
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel("Queued: \(q.text)")
                    .accessibilityIdentifier("queued-\(q.id)")
                }
            }
        }
    }

    func statusText(_ reason: String, count: Int) -> String {
        let why: String
        switch reason {
        case "failed": why = "Failed"
        case "interrupted": why = "Stopped"
        default: why = "Not sent"
        }
        return "\(why) · \(count == 1 ? "1 message" : "\(count) messages") waiting"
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
                            .padding(.horizontal, Theme.Space.s2)
                            .padding(.top, Theme.Space.s2)
                            .accessibilityAddTraits(.isHeader)
                    }
                    Button { onPick(c) } label: {
                        VStack(alignment: .leading, spacing: 2) {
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
                        .padding(.horizontal, Theme.Space.s2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("command-option-\(c.name)")
                }
            }
        }
        .frame(maxHeight: 240)
        .accessibilityIdentifier("command-menu")
    }
}
