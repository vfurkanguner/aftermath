import AftermathKit
import Foundation
import Observation

/// One open thread: its folded transcript, live from `SubscribeThread` (resumed by seq on every
/// reconnect). Batches are folded at most 30 times a second (spec §7.4).
@MainActor
@Observable
final class ThreadModel {
    let threadId: String
    private(set) var view = ThreadView()
    private(set) var error: String?
    private(set) var loaded = false
    @ObservationIgnored private var buffer: [ThreadEvent] = []
    @ObservationIgnored private var flushScheduled = false
    @ObservationIgnored private var task: Task<Void, Never>?
    /// The seq the next subscription resumes after: the last event received, folded or buffered.
    @ObservationIgnored private var received = 0

    /// AFT-587: the chat's "/" menu (`ListComposerCommands`), read each time the menu opens.
    private(set) var commands: [ComposerCommand] = []

    init(threadId: String) { self.threadId = threadId }

    func loadCommands(on connection: HostConnection) {
        let id = threadId
        Task { [weak self] in
            guard let client = try? await connection.connectedClient() else { return }
            let list = await ComposerCommands.list(threadId: id, via: client)
            await MainActor.run { self?.commands = list }
        }
    }

    func follow(_ connection: HostConnection) {
        guard task == nil else { return }
        let id = threadId
        task = Task { [weak self] in
            await connection.followThread(
                id,
                lastSeq: { await MainActor.run { self?.received ?? 0 } },
                apply: { events in await MainActor.run { self?.receive(events) } },
                failed: { f in await MainActor.run { self?.error = f.message } }
            )
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }

    private func receive(_ events: [ThreadEvent]) {
        loaded = true
        error = nil
        buffer += events
        received = max(received, events.map(\.seq).max() ?? 0)
        guard !flushScheduled else { return }
        flushScheduled = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(33))
            self?.flush()
        }
    }

    private func flush() {
        flushScheduled = false
        guard !buffer.isEmpty else { return }
        view.fold(buffer)
        buffer = []
        // Update narrow scalar derivations only when they change so `ComposerBar` skips 30 Hz
        // text-delta redraws while a turn streams.
        let runningNow = view.turns.last?.state == .running
        if turnRunning != runningNow { turnRunning = runningNow }
        let questionNow: Bool = if let turn = view.turns.last {
            turn.parts.contains { part in
                if case let .approval(a) = part { return a.isQuestion && turn.isAnswerable(a) }
                return false
            }
        } else {
            false
        }
        if questionOpen != questionNow { questionOpen = questionNow }
        let suggestionNow = view.composerSuggestion(enabled: true, running: runningNow)
        if suggestedPrompt != suggestionNow { suggestedPrompt = suggestionNow }
        // An answer that landed (or was made elsewhere) frees its card.
        if !answering.isEmpty {
            var decided = Set<String>()
            for turn in view.turns {
                for case let .approval(a) in turn.parts where a.decision != nil { decided.insert(a.requestId) }
            }
            answering.subtract(decided)
        }
    }

    // MARK: steering (spec §7.3)

    /// The composer's text.
    var draft = ""
    private(set) var sending = false
    /// The last steering failure, shown over the composer until the next action.
    private(set) var actionError: String?
    /// Approvals answered from here whose `approval-resolved` hasn't come back yet.
    private(set) var answering: Set<String> = []
    private(set) var stopping = false
    private(set) var stoppingSubagents: Set<String> = []
    /// Shown briefly after a message went to the queue.
    private(set) var lastQueued = false

    /// Stored scalar derivations updated in `flush()` only on state transitions so `ComposerBar`
    /// never subscribes to `view` directly during 30 Hz text-delta streaming.
    private(set) var turnRunning = false
    private(set) var questionOpen = false
    private(set) var suggestedPrompt: String?

    func queues(_ summary: ThreadSummary?) -> Bool {
        Composer.queues(status: summary?.status, turnRunning: turnRunning, queued: summary?.queue.count ?? 0)
    }

    func send(on connection: HostConnection, summary: ThreadSummary?) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !sending else { return }
        let queue = queues(summary)
        let id = threadId
        sending = true
        actionError = nil
        Task {
            do {
                let client = try await connection.connectedClient()
                let outcome = try await Composer.send(text, threadId: id, queue: queue, via: client)
                // Words typed while it was sending stay.
                if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
                if case .queued = outcome { flashQueued() }
            } catch {
                actionError = Self.words(error)
            }
            sending = false
        }
    }

    func respond(_ approval: ApprovalPart, _ answer: ApprovalAnswer, on connection: HostConnection) {
        guard !answering.contains(approval.requestId) else { return }
        answering.insert(approval.requestId)
        run(.respond(threadId: threadId, requestId: approval.requestId, answer), on: connection) { [weak self] failed in
            if failed { self?.answering.remove(approval.requestId) }
        }
    }

    func stopTurn(on connection: HostConnection) {
        guard !stopping else { return }
        stopping = true
        run(.interrupt(threadId: threadId), on: connection) { [weak self] _ in self?.stopping = false }
    }

    func stopSubagent(_ runId: String, on connection: HostConnection) {
        guard !stoppingSubagents.contains(runId) else { return }
        stoppingSubagents.insert(runId)
        run(.stopSubagent(threadId: threadId, runId: runId), on: connection) { [weak self] _ in self?.stoppingSubagents.remove(runId) }
    }

    func removeQueued(_ id: String, on connection: HostConnection) {
        run(.removeQueued(threadId: threadId, id: id), on: connection) { _ in }
    }

    func sendQueuedNow(on connection: HostConnection) {
        run(.sendQueuedNow(threadId: threadId), on: connection) { _ in }
    }

    func clearActionError() { actionError = nil }

    /// A new chat whose first message didn't go (spec §12): its words wait in this composer.
    func restoreUnsent(_ text: String, error: String?) {
        if draft.isEmpty { draft = text }
        actionError = error
    }

    private func run(_ call: SteerCall, on connection: HostConnection, done: @escaping @MainActor (_ failed: Bool) -> Void) {
        actionError = nil
        Task {
            do {
                try await connection.perform(call)
                done(false)
            } catch {
                actionError = Self.words(error)
                done(true)
            }
        }
    }

    private func flashQueued() {
        lastQueued = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            self?.lastQueued = false
        }
    }

    static func words(_ error: Error) -> String {
        if let f = error as? RpcFailure { return f == .disconnected ? "Not connected to the Mac." : f.message }
        if let h = error as? HostError { return h.message }
        return error.localizedDescription
    }
}
