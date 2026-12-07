import AftermathKit
import Foundation
import Observation

/// One project's board on one host (`WatchBoard`), followed while the Board screen shows it.
@MainActor
@Observable
final class BoardModel {
    let host: HostModel
    let projectId: String
    private(set) var board: BoardSnapshot?
    private(set) var error: String?
    @ObservationIgnored private var task: Task<Void, Never>?

    init(host: HostModel, projectId: String) {
        self.host = host
        self.projectId = projectId
    }

    func start() {
        guard task == nil else { return }
        let conn = host.connection
        let projectId = projectId
        task = Task { [weak self] in
            await conn.followBoard(
                projectId,
                apply: { b in await MainActor.run { self?.board = b; self?.error = nil } },
                failed: { f in await MainActor.run { self?.error = f.message } }
            )
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }
}
