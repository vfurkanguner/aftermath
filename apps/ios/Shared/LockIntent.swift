import AftermathKit
import AppIntents

/// A button on the lock screen, in the Dynamic Island or in a widget. As a `LiveActivityIntent` it
/// runs in the app, in the background: only the app holds the key that signs for this iPhone. iOS
/// asks for Face ID first when the phone is locked.
struct LockIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Answer a thread"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    /// Set by the app as it launches; the extension, which shares this file, never runs it.
    @MainActor static var run: (_ hostId: String, _ threadId: String, _ act: LockAct) async -> Void = { _, _, _ in }

    @Parameter(title: "Computer") var hostId: String
    @Parameter(title: "Thread") var threadId: String
    @Parameter(title: "Action") var verb: String
    @Parameter(title: "Reference") var ref: String

    init() {}

    init(hostId: String, threadId: String, act: LockAct) {
        self.hostId = hostId
        self.threadId = threadId
        verb = act.verb
        ref = act.ref
    }

    func perform() async throws -> some IntentResult {
        if let act = LockAct(verb: verb, ref: ref) { await Self.run(hostId, threadId, act) }
        return .result()
    }
}
