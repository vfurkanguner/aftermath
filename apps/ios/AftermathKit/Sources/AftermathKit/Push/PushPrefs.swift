import Foundation

/// This phone's switches on one host (`PushPrefs`, spec §6.5): all on by default. Tolerant: a
/// missing switch reads as on, like the host's default.
public struct PushPrefs: Codable, Equatable, Sendable {
    public var approvals: Bool
    public var turns: Bool
    public var cards: Bool

    public init(approvals: Bool = true, turns: Bool = true, cards: Bool = true) {
        self.approvals = approvals
        self.turns = turns
        self.cards = cards
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        approvals = (try? c.decodeIfPresent(Bool.self, forKey: .approvals)) ?? true
        turns = (try? c.decodeIfPresent(Bool.self, forKey: .turns)) ?? true
        cards = (try? c.decodeIfPresent(Bool.self, forKey: .cards)) ?? true
    }

    /// `SetPushPrefs`'s payload: `{ prefs: { approvals, turns, cards } }`.
    public var payload: JSONValue {
        .object(["prefs": .object(["approvals": .bool(approvals), "turns": .bool(turns), "cards": .bool(cards)])])
    }
}

/// `GetPushPrefs`: the switches, whether this phone's token is registered, and whether the host can
/// send at all (`configured`: it has an APNs key). `GetApnsStatus` is host-only, so this is how the
/// phone learns about the key.
public struct PushPrefsAnswer: Codable, Equatable, Sendable {
    public let prefs: PushPrefs
    public let registered: Bool
    public let configured: Bool

    public init(prefs: PushPrefs, registered: Bool, configured: Bool) {
        self.prefs = prefs
        self.registered = registered
        self.configured = configured
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        prefs = (try? c.decodeIfPresent(PushPrefs.self, forKey: .prefs)) ?? PushPrefs()
        registered = (try? c.decodeIfPresent(Bool.self, forKey: .registered)) ?? false
        configured = (try? c.decodeIfPresent(Bool.self, forKey: .configured)) ?? false
    }
}

/// The phone's own notification permission, as far as Settings cares.
public enum NotificationPermission: Equatable, Sendable {
    case allowed
    case denied
    /// Not asked yet (or not known yet): nothing to say.
    case undetermined
}

/// What a host's "Notifications" group shows (spec §7.3).
public enum PushSettingsState: Equatable, Sendable {
    case loading
    /// The host has no APNs key: "Notifications need an APNs key on <host>".
    case noKey
    /// The switches, with whether the phone itself refuses notifications.
    case switches(PushPrefs, phoneDenied: Bool)
    /// The prefs could not be read (offline, an older host…).
    case failed(String)

    public init(answer: PushPrefsAnswer, permission: NotificationPermission) {
        self = answer.configured ? .switches(answer.prefs, phoneDenied: permission == .denied) : .noKey
    }
}

public extension RpcClient {
    func pushPrefs() async throws -> PushPrefsAnswer {
        try await call(RpcTag.getPushPrefs, as: PushPrefsAnswer.self)
    }

    func setPushPrefs(_ prefs: PushPrefs) async throws {
        _ = try await call(RpcTag.setPushPrefs, prefs.payload)
    }
}
