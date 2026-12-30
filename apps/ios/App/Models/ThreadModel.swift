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
    /// Opened to see what its last turn changed: that opens once, as soon as it is here.
    @ObservationIgnored var reviewFirst = false
    @ObservationIgnored private var buffer: [ThreadEvent] = []
    @ObservationIgnored private var flushScheduled = false
    @ObservationIgnored private var lastFlushAt: ContinuousClock.Instant?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var task: Task<Void, Never>?
    /// The seq the next subscription resumes after: the last event received, folded or buffered.
    @ObservationIgnored private var received = 0
    /// Incremented whenever the owner sends a message from this iPhone so the transcript smoothly
    /// re-pins to the bottom even if the reader was scrolled up reading earlier turns.
    private(set) var userSendNonce = 0

    /// AFT-587: the chat's "/" menu (`ListComposerCommands`), read each time the menu opens.
    private(set) var commands: [ComposerCommand] = []

    /// When the copy this began from was saved on this iPhone, and its last seq; nil: none was.
    @ObservationIgnored private var saved: (at: Date, seq: Int)?

    init(threadId: String) { self.threadId = threadId }

    func loadCommands(on connection: HostConnection) {
        let id = threadId
        Task { [weak self] in
            guard let client = try? await connection.connectedClient() else { return }
            let list = await ComposerCommands.list(threadId: id, via: client)
            await MainActor.run { self?.commands = list }
        }
    }

    /// Shows the copy saved on this iPhone, then what came after it.
    func follow(_ host: HostModel) {
        left = nil
        guard task == nil else { return }
        let id = threadId
        let hostId = host.id
        let connection = host.connection
        self.hostId = hostId
        task = Task { [weak self] in
            if self?.received == 0, let copy = await ThreadCache.app.thread(id, host: hostId) { self?.begin(from: copy) }
            if Task.isCancelled { return }
            await connection.followThread(
                id,
                lastSeq: { await MainActor.run { self?.received ?? 0 } },
                apply: { events in await MainActor.run { self?.receive(events) } },
                failed: { f in await self?.refused(f) }
            )
        }
    }

    @ObservationIgnored private var hostId = ""

    private func begin(from copy: ThreadCache.SavedThread) {
        guard received == 0, copy.view.lastSeq > 0 else { return }
        saved = (copy.savedAt, copy.view.lastSeq)
        received = copy.view.lastSeq
        view = copy.view
        loaded = true
        derive()
    }

    /// Gone on the Mac, or no longer this person's to read: the copy goes too.
    private func refused(_ failure: RpcFailure) async {
        error = failure.message
        guard case let .fail(tag, _) = failure, tag == "NotFound" || tag == "AccessRemoved" else { return }
        await ThreadCache.app.remove(thread: threadId, host: hostId)
        startOver()
        loaded = true
    }

    private func startOver() {
        view = ThreadView()
        buffer = []
        received = 0
        saved = nil
        loaded = false
        derive()
    }

    /// The Mac's history ends before the copy does (its database was put back): read it all again.
    func check(against summary: ThreadSummary?, on host: HostModel) {
        guard let saved, let at = host.workspaceAt, at > saved.at, let last = summary?.lastSeq else { return }
        guard last < saved.seq else { self.saved = nil; return }
        stop()
        startOver()
        let id = threadId
        Task {
            await ThreadCache.app.remove(thread: id, host: host.id)
            follow(host)
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        persistNow()
    }

    private func receive(_ events: [ThreadEvent]) {
        loaded = true
        error = nil
        buffer += events
        received = max(received, events.map(\.seq).max() ?? 0)
        guard !flushScheduled else { return }
        let now = ContinuousClock.now
        let window = Duration.milliseconds(50)
        // First token (or after an idle gap): flush immediately for 0 ms latency; coalesce rapid
        // streaming bursts into smooth 20 Hz frames instead of 30 Hz layout storms.
        if let last = lastFlushAt, now - last < window {
            flushScheduled = true
            let remaining = window - (now - last)
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: remaining)
                self?.flush()
            }
        } else {
            flush()
        }
    }

    private func flush() {
        flushScheduled = false
        guard !buffer.isEmpty else { return }
        let wasRunning = turnRunning
        lastFlushAt = .now
        view.fold(buffer)
        buffer = []
        derive()
        if wasRunning && !turnRunning {
            persistNow()
        } else {
            schedulePersist()
        }
    }

    private func schedulePersist() {
        guard saveTask == nil else { return }
        saveTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            self?.saveTask = nil
            self?.persistNow()
        }
    }

    private func persistNow() {
        saveTask?.cancel()
        saveTask = nil
        guard view.lastSeq > 0, !hostId.isEmpty else { return }
        let (copy, id, host) = (view, threadId, hostId)
        Task { await ThreadCache.app.save(copy, thread: id, host: host) }
    }

    private func derive() {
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
        let repliesNow = view.turns.reduce(0) { n, turn in
            n + turn.parts.reduce(0) { m, part in if case .text(_, _, nil) = part { m + 1 } else { m } }
        }
        if replies != repliesNow { replies = repliesNow }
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

    /// The reader writes in a card of the transcript (what to change in a plan, their own answer).
    var writingInCard = false
    /// The composer is taking dictation: what it hears goes into the draft.
    var dictating = false
    /// The composer's text.
    var draft = ""
    let tray = AttachmentTray()
    /// What is asked of the bot whose conversation this is.
    let bot = BotAsker()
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
    /// How many messages the agent has written, for "new since you scrolled up".
    private(set) var replies = 0

    func queues(_ summary: ThreadSummary?) -> Bool {
        Composer.queues(status: summary?.status, turnRunning: turnRunning, queued: summary?.queue.count ?? 0)
    }

    /// The thread closed while a message was on its way: where its words wait if it does not go.
    @ObservationIgnored private var left: HostModel?

    /// The thread closed. Files a message still needs stay until it went.
    func leave(_ host: HostModel) {
        if sending { left = host } else { tray.close(on: host.connection) }
    }

    /// The end of a send whose thread closed meanwhile: what did not go waits in the thread.
    private func finishLeaving(unsent text: String?, _ why: String?) {
        guard let host = left else { return }
        left = nil
        if let text, !text.isEmpty { host.outbox.add(text, threadId: threadId, error: why) }
        tray.close(on: host.connection)
    }

    func send(on connection: HostConnection, summary: ThreadSummary?) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !tray.items.isEmpty, !sending, tray.preparing == 0 else { return }
        let queue = queues(summary)
        let id = threadId
        sending = true
        actionError = nil
        Task {
            do {
                let client = try await connection.connectedClient()
                // Warned of a file with secrets: nothing went yet.
                guard let ids = try await tray.upload(via: client) else {
                    sending = false
                    finishLeaving(unsent: text, "Not sent: a file with it may hold secrets.")
                    return
                }
                let outcome = try await Composer.send(text, threadId: id, attachmentIds: ids, queue: queue, via: client)
                tray.sent(ids)
                userSendNonce += 1
                // Words typed while it was sending stay.
                if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
                if case .queued = outcome { flashQueued() }
                finishLeaving(unsent: nil, nil)
            } catch {
                actionError = Self.words(error)
                finishLeaving(unsent: text, actionError)
            }
            sending = false
        }
    }

    /// Something of ours sent for the reader ("Continue", "Try again"), never through the draft.
    func say(_ text: String, on connection: HostConnection, summary: ThreadSummary?) {
        guard !sending else { return }
        let queue = queues(summary)
        let id = threadId
        sending = true
        actionError = nil
        Task {
            do {
                let client = try await connection.connectedClient()
                _ = try await Composer.send(text, threadId: id, queue: queue, via: client)
                userSendNonce += 1
            } catch { actionError = Self.words(error) }
            finishLeaving(unsent: nil, nil)
            sending = false
        }
    }

    /// The last message once more, in its own place.
    func tryAgain(_ turn: AftermathKit.TurnView, on connection: HostConnection) {
        run(.edit(threadId: threadId, turnId: turn.turnId, text: turn.userText), on: connection) { _ in }
    }

    private(set) var undoing = false

    func undo(_ turn: AftermathKit.TurnView, on connection: HostConnection) {
        guard !undoing else { return }
        undoing = true
        run(.undoTurn(threadId: threadId, turnId: turn.turnId), on: connection) { [weak self] _ in self?.undoing = false }
    }

    func stopJob(_ id: String, on connection: HostConnection) {
        run(.stopJob(threadId: threadId, jobId: id), on: connection) { _ in }
    }

    /// A sleeping cloud host is woken for the answer; the card stays "answering" until it went.
    func respond(_ approval: ApprovalPart, _ answer: ApprovalAnswer, on host: HostModel) {
        guard !answering.contains(approval.requestId) else { return }
        answering.insert(approval.requestId)
        run(.respond(threadId: threadId, requestId: approval.requestId, answer), via: { try await host.readyClient() }) { [weak self] failed in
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
        run(call, via: { try await connection.connectedClient() }, done: done)
    }

    private func run(_ call: SteerCall, via client: @escaping @MainActor () async throws -> RpcClient, done: @escaping @MainActor (_ failed: Bool) -> Void) {
        actionError = nil
        Task {
            do {
                try await client().perform(call)
                done(false)
            } catch {
                // Why it did not wake is already said over the composer (`CloudNotice`).
                if !(error is WakeFailure) { actionError = Self.words(error) }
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
        SteerWords.of(error)
    }
}
