import Foundation
import Observation

/// A message written while the Mac was away (or a cloud host asleep). It goes when it answers.
public struct WaitingMessage: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let threadId: String
    public let text: String
    /// Why it did not go; it then waits for its writer, not for the Mac.
    public var error: String?
    /// It left for the Mac and no answer came yet.
    public var sending: Bool?
}

/// One Mac's waiting messages, in the order they were written, kept over a relaunch.
@MainActor
@Observable
public final class Outbox {
    public private(set) var messages: [WaitingMessage]
    @ObservationIgnored private let key: String
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var sending = false
    /// Asked to send while it was: it looks once more before it stops.
    @ObservationIgnored private var again = false

    public init(hostId: String, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        key = "outbox.\(hostId)"
        messages = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode([WaitingMessage].self, from: $0) } ?? []
        // The app ended while these were on their way: they may have arrived, so they are not sent again.
        for i in messages.indices where messages[i].sending == true {
            messages[i].sending = nil
            messages[i].error = "It may have arrived. Check before sending again."
        }
    }

    public func of(_ threadId: String) -> [WaitingMessage] { messages.filter { $0.threadId == threadId } }

    public func add(_ text: String, threadId: String, error: String? = nil) {
        messages.append(WaitingMessage(id: UUID().uuidString, threadId: threadId, text: text, error: error))
        save()
    }

    public func remove(_ id: String) {
        messages.removeAll { $0.id == id }
        save()
    }

    /// The Mac was unpaired: nothing of its stays.
    public func clear() {
        messages = []
        save()
    }

    /// Sends what waits, oldest first; called whenever the Mac answers.
    public func flush(on connection: HostConnection) {
        guard messages.contains(where: { $0.error == nil }) else { return }
        if sending {
            again = true
            return
        }
        sending = true
        Task {
            defer {
                sending = false
                // Connected again just as this one gave up on the connection before.
                if again { again = false; flush(on: connection) }
            }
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
                    messages[i].error = (error as? RpcFailure) == .disconnected ? "The Mac left while this was sent." : SteerWords.of(error)
                    save()
                }
            }
        }
    }

    private func save() {
        if messages.isEmpty {
            defaults.removeObject(forKey: key)
        } else {
            defaults.set(try? JSONEncoder().encode(messages), forKey: key)
        }
    }
}
