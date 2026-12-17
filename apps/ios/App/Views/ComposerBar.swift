import AftermathDesign
import AftermathKit
import SwiftUI

/// The bottom of a thread (spec §7.3): messages waiting in the queue, the composer (Send, or Queue
/// while a turn runs), and Stop while a turn runs.
/// Calm redesign 4: a floating pill; Send is the inverse circle, the queue glyph while a turn runs.
/// The design's + attach, mic, model and mode chips are left out: a thread's send carries text only
/// (`Composer.send`), the phone has no dictation of its own, and the contract can't change a
/// thread's model or mode mid-thread.
struct ComposerBar: View {
    let host: HostModel
    let model: ThreadModel
    @FocusState private var focused: Bool

    var summary: ThreadSummary? { host.thread(model.threadId) }

    /// AFT-539: the desktop composer's suggested next message (`composerSuggestion`), offered while
    /// the input is empty; the owner's first keystroke hides it.
    var suggestion: String? {
        guard model.draft.isEmpty else { return nil }
        let running = model.turnRunning || summary?.status == .running
        return model.view.composerSuggestion(enabled: host.suggestNext, running: running)
    }

    var body: some View {
        @Bindable var model = model
        let queues = model.queues(summary)
        ComposerBarShell {
            if !host.isConnected {
                StatusBadge(text: host.stateText, tone: host.stateTone, icon: host.stateIcon, live: host.state == .connecting, quiet: true)
                    .frame(maxWidth: .infinity)
            }
            if let error = model.actionError {
                InlineNotice(text: error) { model.clearActionError() }
                    .accessibilityIdentifier("composer-error")
            }
            QueueList(host: host, model: model)
            if model.lastQueued {
                HStack(spacing: Theme.Space.s1) {
                    Icon(.clock, size: .sm)
                    Text("Queued: it's sent when the running turn ends")
                }
                .font(Theme.Typeface.base)
                .foregroundStyle(Theme.textTertiary)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("composer-queued")
            }
            if let suggestion {
                SuggestionChip(text: suggestion) {
                    model.draft = suggestion
                    focused = true
                }
            }
        } field: {
            ComposerField(placeholder: queues ? "Queue a message" : "Message", text: $model.draft, focused: $focused)
                .accessibilityIdentifier("composer-input")
        } actions: {
            if model.turnRunning {
                RoundAction(icon: .stop, label: "Stop", destructive: true) { model.stopTurn(on: host.connection) }
                    .disabled(model.stopping || !host.isConnected)
                    .accessibilityIdentifier("composer-stop")
            }
            RoundAction(icon: queues ? .queue : .arrowUp, label: queues ? "Queue" : "Send", busy: model.sending) {
                model.send(on: host.connection, summary: summary)
            }
            .disabled(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.sending || !host.isConnected)
            .accessibilityIdentifier("composer-send")
        }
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

/// The thread's queue (`Thread.queue`), each message marked as queued; a paused queue offers Send now.
struct QueueList: View {
    let host: HostModel
    let model: ThreadModel

    var body: some View {
        if let summary = host.thread(model.threadId), !summary.queue.isEmpty {
            VStack(alignment: .trailing, spacing: Theme.Space.s1_5) {
                if let paused = summary.queuePaused {
                    // Calm Queue: the reason in tertiary with its pause glyph, Send now in the primary.
                    HStack(spacing: Theme.Space.s2) {
                        HStack(spacing: Theme.Space.s1) {
                            Icon(.pause, size: .sm)
                            Text(pausedText(paused))
                        }
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textTertiary)
                        .accessibilityElement(children: .combine)
                        Spacer(minLength: Theme.Space.s2)
                        Button { model.sendQueuedNow(on: host.connection) } label: {
                            Text("Send now")
                                .font(Theme.Typeface.md.weight(.medium))
                                .foregroundStyle(Theme.tint)
                                .frame(minHeight: Theme.Size.touch)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("queue-send-now")
                    }
                }
                ForEach(summary.queue) { q in
                    VStack(alignment: .trailing, spacing: 0) {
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
                        HStack(spacing: Theme.Space.s1) {
                            Icon(.clock, size: .sm)
                            Text("Queued")
                        }
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textTertiary)
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("queued-\(q.id)")
                }
            }
        }
    }

    func pausedText(_ reason: String) -> String {
        switch reason {
        case "failed": return "Paused: the last turn failed"
        case "interrupted": return "Paused: the last turn was stopped"
        default: return "Paused: a message couldn't be sent"
        }
    }
}
