import AftermathKit
import Foundation
import Observation

/// What this iPhone asks of one bot, one thing at a time. The bot as it is then comes with the list.
@MainActor
@Observable
final class BotAsker {
    enum Sheet: Identifiable {
        case starts, asks
        var id: Self { self }
    }

    private(set) var busy = false
    /// Why the last one failed, until the screen has said it.
    var failure: String?
    /// Part of how it will work, to change.
    var sheet: Sheet?
    /// "Custom" was tapped: the name is typed under the conversation.
    private(set) var naming = 0
    /// The look picked and not kept yet.
    var look: BotLook?
    /// The bugs it was told to fix from here.
    private(set) var fixing: Set<Int> = []

    func typeName() { naming += 1 }

    func ask(_ bot: Bot, _ what: BotCall, on host: HostModel, then: @escaping @MainActor () -> Void = {}) {
        run {
            try await host.connection.bot(bot.id, what)
            if case let .fix(number) = what { self.fixing.insert(number) }
            then()
        }
    }

    func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        failure = nil
        Task {
            do { try await work() } catch { failure = ThreadModel.words(error) }
            busy = false
        }
    }
}
