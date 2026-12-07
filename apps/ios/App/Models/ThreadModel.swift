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

    init(threadId: String) { self.threadId = threadId }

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
    }
}
