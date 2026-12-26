import AftermathKit
import Foundation
import Observation

/// A message written while the Mac was away. It goes when the Mac answers.
struct WaitingMessage: Codable, Identifiable, Equatable {
    let id: String
    let threadId: String
    let text: String
    /// Why it did not go; it then waits for its writer, not for the Mac.
    var error: String?
    /// It left for the Mac and no answer came yet.
    var sending: Bool?
}

/// One Mac's waiting messages, in the order they were written, kept over a relaunch.
@MainActor
@Observable
final class Outbox {
    private(set) var messages: [WaitingMessage]
    @ObservationIgnored private let key: String
    @ObservationIgnored private var sending = false

    init(hostId: String) {
        key = "outbox.\(hostId)"
        messages = UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode([WaitingMessage].self, from: $0) } ?? []
        // The app ended while these were on their way: they may have arrived, so they are not sent again.
        for i in messages.indices where messages[i].sending == true {
            messages[i].sending = nil
            messages[i].error = "It may have arrived. Check before sending again."
        }
    }

    func of(_ threadId: String) -> [WaitingMessage] { messages.filter { $0.threadId == threadId } }

    func add(_ text: String, threadId: String, error: String? = nil) {
        messages.append(WaitingMessage(id: UUID().uuidString, threadId: threadId, text: text, error: error))
        save()
    }

    func remove(_ id: String) {
        messages.removeAll { $0.id == id }
        save()
    }

    /// The Mac was unpaired: nothing of its stays.
    func clear() {
        messages = []
        save()
    }

    /// Sends what waits, oldest first; called whenever the Mac answers.
    func flush(on connection: HostConnection) {
        guard !sending, messages.contains(where: { $0.error == nil }) else { return }
        sending = true
        Task {
            defer { sending = false }
            while let next = messages.first(where: { $0.error == nil }) {
                // Not reached: it goes on waiting. Failing after it left is another matter: it may
                // have arrived, and sending it again could say it twice.
                guard let client = try? await connection.connectedClient() else { return }
                guard let sent = messages.firstIndex(where: { $0.id == next.id }) else { continue }
                messages[sent].sending = true
                save()
                do {
                    _ = try await Composer.send(next.text, threadId: next.threadId, queue: false, via: client)
                    remove(next.id)
                } catch {
                    guard let i = messages.firstIndex(where: { $0.id == next.id }) else { continue }
                    messages[i].sending = nil
                    messages[i].error = (error as? RpcFailure) == .disconnected ? "The Mac left while this was sent." : ThreadModel.words(error)
                    save()
                }
            }
        }
    }

    private func save() {
        if messages.isEmpty {
            UserDefaults.standard.removeObject(forKey: key)
        } else {
            UserDefaults.standard.set(try? JSONEncoder().encode(messages), forKey: key)
        }
    }
}
