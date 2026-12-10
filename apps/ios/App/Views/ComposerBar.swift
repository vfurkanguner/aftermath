import AftermathDesign
import AftermathKit
import SwiftUI

/// The bottom of a thread (spec §7.3): messages waiting in the queue, the composer (Send, or Queue
/// while a turn runs), and Stop while a turn runs.
struct ComposerBar: View {
    let host: HostModel
    let model: ThreadModel
    @FocusState private var focused: Bool

    var summary: ThreadSummary? { host.thread(model.threadId) }

    var body: some View {
        @Bindable var model = model
        let queues = model.queues(summary)
        ComposerBarShell {
            if !host.isConnected {
                StatusBadge(text: host.stateText, tone: host.stateTone, icon: host.stateIcon, live: host.state == .connecting)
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
                .font(Theme.Typeface.sm)
                .foregroundStyle(Theme.textMuted)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("composer-queued")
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

/// The thread's queue (`Thread.queue`), each message marked as queued; a paused queue offers Send now.
struct QueueList: View {
    let host: HostModel
    let model: ThreadModel

    var body: some View {
        if let summary = host.thread(model.threadId), !summary.queue.isEmpty {
            VStack(alignment: .trailing, spacing: Theme.Space.s1) {
                if let paused = summary.queuePaused {
                    HStack {
                        Text(pausedText(paused)).font(Theme.Typeface.sm).foregroundStyle(Theme.status(.warning).fg)
                        Spacer()
                        Button("Send now") { model.sendQueuedNow(on: host.connection) }
                            .buttonStyle(.text)
                            .accessibilityIdentifier("queue-send-now")
                    }
                }
                ForEach(summary.queue) { q in
                    HStack(alignment: .top, spacing: Theme.Space.s1) {
                        Spacer(minLength: Theme.Size.bubbleGutter)
                        VStack(alignment: .trailing, spacing: Theme.Space.s0_5) {
                            Text(q.text).lineLimit(3)
                                .font(Theme.Typeface.md)
                                .foregroundStyle(Theme.text)
                                .padding(.horizontal, Theme.Space.s3)
                                .padding(.vertical, Theme.Space.s1_5)
                                .background(Theme.selection, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
                                        .strokeBorder(Theme.tint, style: StrokeStyle(lineWidth: Theme.hairline, dash: [Theme.Space.s1, Theme.Space.s1]))
                                )
                            HStack(spacing: Theme.Space.s1) {
                                Icon(.clock, size: .sm)
                                Text("Queued")
                            }
                            .font(Theme.Typeface.xs)
                            .foregroundStyle(Theme.textMuted)
                        }
                        IconButton(.close, label: "Remove queued message", size: .sm) { model.removeQueued(q.id, on: host.connection) }
                            .accessibilityIdentifier("queue-remove-\(q.id)")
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
