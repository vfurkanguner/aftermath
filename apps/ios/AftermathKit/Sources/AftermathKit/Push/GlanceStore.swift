import CryptoKit
import Foundation

/// What the app and its extensions share about what runs: each host's last glance, how the lock
/// screen shows it, and where a new thread starts. In the Keychain group they share, as the glances
/// hold thread names.
public struct GlanceStore: Sendable {
    let store: SecretStore

    public init(store: SecretStore) { self.store = store }

    static func key(_ hostId: String) -> String { "glance.\(hostId)" }
    static let prefsKey = "live.prefs"
    static let lookKey = "live.look"
    static let newThreadKey = "widget.new"

    private func read<T: Decodable>(_ key: String) -> T? {
        store.get(key).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    private func write(_ value: some Encodable, _ key: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? store.set(key, data)
    }

    public func glance(hostId: String) -> Glance? { read(Self.key(hostId)) }

    /// Keeps a newer glance. True when the widgets would show something else: the same threads a
    /// little later are not worth one of the few redraws iOS allows a day.
    @discardableResult
    public func save(_ glance: Glance) -> Bool {
        guard !glance.part else { return false }
        let old = self.glance(hostId: glance.hostId)
        guard glance.at > old?.at ?? 0 else { return false }
        write(glance, Self.key(glance.hostId))
        guard let old else { return true }
        // Shown as gone quiet meanwhile: this says it is not.
        if old.busy, glance.at - old.at >= WidgetBoard.quietAfter * 1000 { return true }
        return Self.shown(old) != Self.shown(glance)
    }

    private static func shown(_ g: Glance) -> [String] {
        ["\(g.working) \(g.needs)"] + g.threads.map { "\($0.id) \($0.state.rawValue) \($0.title) \($0.ask?.requestId ?? "")" }
    }

    public var prefs: LivePrefs {
        get { read(Self.prefsKey) ?? LivePrefs() }
        nonmutating set { write(newValue, Self.prefsKey) }
    }

    public var look: LockLook {
        get { read(Self.lookKey) ?? LockLook() }
        nonmutating set { write(newValue, Self.lookKey) }
    }

    public var newThread: NewThreadPlace? {
        get { read(Self.newThreadKey) }
        nonmutating set {
            if let newValue { write(newValue, Self.newThreadKey) } else { store.delete(Self.newThreadKey) }
        }
    }
}

/// Where the last new thread went, for the New thread widget.
public struct NewThreadPlace: Codable, Equatable, Sendable {
    public let hostId: String
    /// Nil: a thread without a project.
    public let projectId: String?
    public let name: String

    public init(hostId: String, projectId: String?, name: String) {
        self.hostId = hostId
        self.projectId = projectId
        self.name = name
    }
}

extension PushEnvelope {
    /// A Live Activity's content: the glance alone, sealed as a notification is.
    public static func glance(_ sealed: String, key: SymmetricKey, deviceId: String) -> Glance? {
        guard let plain = try? plaintext(sealed, key: key, deviceId: deviceId) else { return nil }
        return try? JSONDecoder().decode(Glance.self, from: plain)
    }
}

extension PushRewrite {
    private struct Carrier: Decodable { let glance: Glance? }

    /// The glance a notification brings along for the widgets, if it does. Apart from its text, so an
    /// unreadable one never costs the notification.
    public static func glance(userInfo: [AnyHashable: Any], hosts: [PairedHost], pushKey: (String) -> SymmetricKey?) -> Glance? {
        guard let sealed = userInfo[PushWire.envelopeKey] as? String else { return nil }
        for host in hosts {
            guard let key = pushKey(host.hostId),
                  let plain = try? PushEnvelope.plaintext(sealed, key: key, deviceId: host.deviceId)
            else { continue }
            let glance = (try? JSONDecoder().decode(Carrier.self, from: plain))?.glance
            return glance?.hostId == host.hostId ? glance : nil
        }
        return nil
    }
}
