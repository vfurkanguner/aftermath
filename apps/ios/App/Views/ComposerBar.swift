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
        VStack(alignment: .leading, spacing: 6) {
            if !host.isConnected {
                Text(host.stateText).font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity)
            }
            if let error = model.actionError {
                HStack {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.orange)
                    Spacer()
                    Button { model.clearActionError() } label: { Image(systemName: "xmark") }
                        .buttonStyle(.plain).foregroundStyle(.secondary)
                }
                .accessibilityIdentifier("composer-error")
            }
            QueueList(host: host, model: model)
            if model.lastQueued {
                Label("Queued: it's sent when the running turn ends", systemImage: "clock")
                    .font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("composer-queued")
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField(queues ? "Queue a message" : "Message", text: $model.draft, axis: .vertical)
                    .lineLimit(1 ... 6)
                    .focused($focused)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 18))
                    .accessibilityIdentifier("composer-input")
                if model.turnRunning {
                    Button { model.stopTurn(on: host.connection) } label: {
                        Image(systemName: "stop.fill").frame(width: 34, height: 34)
                    }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.circle)
                    .tint(.red)
                    .disabled(model.stopping || !host.isConnected)
                    .accessibilityLabel("Stop")
                    .accessibilityIdentifier("composer-stop")
                }
                Button { model.send(on: host.connection, summary: summary) } label: {
                    Group {
                        if model.sending { ProgressView() } else { Image(systemName: queues ? "text.badge.plus" : "arrow.up") }
                    }
                    .frame(width: 34, height: 34)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.circle)
                .disabled(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.sending || !host.isConnected)
                .accessibilityLabel(queues ? "Queue" : "Send")
                .accessibilityIdentifier("composer-send")
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }
}

/// The thread's queue (`Thread.queue`), each message marked as queued; a paused queue offers Send now.
struct QueueList: View {
    let host: HostModel
    let model: ThreadModel

    var body: some View {
        if let summary = host.thread(model.threadId), !summary.queue.isEmpty {
            VStack(alignment: .trailing, spacing: 4) {
                if let paused = summary.queuePaused {
                    HStack {
                        Text(pausedText(paused)).font(.caption).foregroundStyle(.orange)
                        Spacer()
                        Button("Send now") { model.sendQueuedNow(on: host.connection) }
                            .font(.caption)
                            .accessibilityIdentifier("queue-send-now")
                    }
                }
                ForEach(summary.queue) { q in
                    HStack(alignment: .top, spacing: 6) {
                        Spacer(minLength: 40)
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(q.text).lineLimit(3)
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.accentColor.opacity(0.35), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
                            Label("Queued", systemImage: "clock").font(.caption2).foregroundStyle(.secondary)
                        }
                        Button { model.removeQueued(q.id, on: host.connection) } label: { Image(systemName: "xmark.circle.fill") }
                            .buttonStyle(.plain).foregroundStyle(.tertiary)
                            .accessibilityLabel("Remove queued message")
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
