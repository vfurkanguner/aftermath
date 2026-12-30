import CryptoKit
import Foundation
import Security

/// Small secrets by key: the Keychain in the app, memory in tests.
public protocol SecretStore: Sendable {
    func get(_ key: String) -> Data?
    func set(_ key: String, _ data: Data) throws
    func delete(_ key: String)
}

public struct StoreError: Error, Equatable {
    public let status: OSStatus
}

/// Generic-password items of one service, readable after first unlock, never leaving this device.
public struct KeychainStore: SecretStore {
    public let service: String
    public let accessGroup: String?

    public init(service: String = "co.getaftermath.ios", accessGroup: String? = nil) {
        self.service = service
        self.accessGroup = accessGroup
    }

    func base(_ key: String) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key]
        if let accessGroup { q[kSecAttrAccessGroup as String] = accessGroup }
        return q
    }

    public func get(_ key: String) -> Data? {
        var q = base(key)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    public func set(_ key: String, _ data: Data) throws {
        let update: [String: Any] = [kSecValueData as String: data]
        var status = SecItemUpdate(base(key) as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = base(key)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw StoreError(status: status) }
    }

    public func delete(_ key: String) {
        SecItemDelete(base(key) as CFDictionary)
    }
}

public final class MemoryStore: SecretStore, @unchecked Sendable {
    let lock = NSLock()
    var items: [String: Data] = [:]

    public init() {}

    public func get(_ key: String) -> Data? { lock.withLock { items[key] } }
    public func set(_ key: String, _ data: Data) throws { lock.withLock { items[key] = data } }
    public func delete(_ key: String) { lock.withLock { _ = items.removeValue(forKey: key) } }
}

/// A host this phone is paired with (spec §5.3 step 4).
public struct PairedHost: Codable, Equatable, Sendable, Identifiable {
    public let hostId: String
    public let hostPub: String
    public var hostName: String
    public let deviceId: String
    /// `address:port`, in the QR's order (LAN, then tailnet).
    public var routes: [String]
    /// The route that answered last: tried first.
    public var lastGoodRoute: String?
    public let owner: Bool
    public let pairedAt: Date
    /// The host's contract version (`"<major>.<minor>"`) as last read (`GetHostInfo`, else
    /// `/hello`'s hint); nil until first dialed. Settings shows it.
    public var contract: String?
    /// The host's Noise static (base64url X25519), from its binding on `POST /noise-key`, checked
    /// against `hostPub`. Nil until this pairing registered its own static: until then the phone
    /// still speaks signed plaintext (the host's "iPhone transition" rule); once set, every
    /// connection to this host is Noise.
    public var hostNoisePub: String?
    /// The Aftermath account (`sub`) that admitted this iPhone (account sign-in, spec 2026-12-11);
    /// nil for a QR pairing. Such a host was found in the account's directory with its Noise static
    /// only: `hostPub` is empty and the host is proven by the pinned Noise handshake alone, so it is
    /// never dialed in plaintext.
    public var account: String?

    public var id: String { hostId }

    /// A cloud host: reached at its own address, never through a relay room.
    public var isCloud: Bool { routes.contains(where: CloudRoute.isCloud) }

    /// Whether the account admitted this host (no signing key known: Noise only).
    public var viaAccount: Bool { account != nil }

    /// The key `/hello`'s proof is checked against; nil for an account host (Noise proves it).
    public var helloPub: String? { viaAccount ? nil : hostPub }

    public init(hostId: String, hostPub: String, hostName: String, deviceId: String, routes: [String], lastGoodRoute: String? = nil, owner: Bool, pairedAt: Date = Date(), hostNoisePub: String? = nil, account: String? = nil) {
        self.hostId = hostId
        self.hostPub = hostPub
        self.hostName = hostName
        self.deviceId = deviceId
        self.routes = routes
        self.lastGoodRoute = lastGoodRoute
        self.owner = owner
        self.pairedAt = pairedAt
        self.hostNoisePub = hostNoisePub
        self.account = account
    }

    /// Routes to dial, in order: last good, then the rest as stored (LAN before tailnet).
    public var dialOrder: [String] {
        var out: [String] = []
        for r in [lastGoodRoute].compactMap({ $0 }) + routes where !out.contains(r) { out.append(r) }
        return out
    }

    /// Adds tailnet routes the host handed over (`GetHostRoutes`), after the ones already known.
    public mutating func learn(_ more: [HostRoute]) {
        learn(routes: more.map(\.text))
    }

    /// Adds routes (`address:port`) not known yet, after the ones already known.
    public mutating func learn(routes more: [String]) {
        for r in more where !routes.contains(r) { routes.append(r) }
    }
}

/// The paired hosts and their push keys, in a `SecretStore`.
public final class HostStore: @unchecked Sendable {
    static let hostsKey = "hosts.v1"
    let store: SecretStore
    let lock = NSLock()

    public init(store: SecretStore) { self.store = store }

    public func hosts() -> [PairedHost] {
        lock.withLock { read() }
    }

    func read() -> [PairedHost] {
        guard let data = store.get(Self.hostsKey) else { return [] }
        return Self.decode(data)
    }

    static func decode(_ data: Data) -> [PairedHost] {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode([PairedHost].self, from: data)) ?? []
    }

    func write(_ hosts: [PairedHost]) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        try store.set(Self.hostsKey, encoder.encode(hosts))
    }

    /// Adds or replaces (re-pairing the same host keeps one entry). A re-pairing (a new device id)
    /// drops the old pairing's Noise static, so the new device registers a fresh one.
    public func save(_ host: PairedHost) throws {
        try lock.withLock {
            let before = read()
            if let old = before.first(where: { $0.hostId == host.hostId }), old.deviceId != host.deviceId {
                store.delete(noiseKeyKey(host.hostId))
            }
            var all = before.filter { $0.hostId != host.hostId }
            all.append(host)
            try write(all)
        }
    }

    public func update(_ hostId: String, _ change: (inout PairedHost) -> Void) throws {
        try lock.withLock {
            var all = read()
            guard let i = all.firstIndex(where: { $0.hostId == hostId }) else { return }
            change(&all[i])
            try write(all)
        }
    }

    public func remove(_ hostId: String) throws {
        try lock.withLock {
            try write(read().filter { $0.hostId != hostId })
            store.delete(pushKeyKey(hostId))
            store.delete(noiseKeyKey(hostId))
            store.delete(GlanceStore.key(hostId))
        }
    }

    func pushKeyKey(_ hostId: String) -> String { "pushkey.\(hostId)" }

    public func savePushKey(_ key: SymmetricKey, hostId: String) throws {
        try store.set(pushKeyKey(hostId), key.withUnsafeBytes { Data($0) })
    }

    public func pushKey(hostId: String) -> SymmetricKey? {
        store.get(pushKeyKey(hostId)).map { SymmetricKey(data: $0) }
    }
}

/// The phone's one signing key (spec §4): made once, kept in the store (a Secure Enclave blob, or
/// a software key's scalar when `soft`).
public enum DeviceKeyStore {
    static func key(soft: Bool) -> String { soft ? "devicekey.soft" : "devicekey.se" }

    public static func loadOrCreate(store: SecretStore, soft: Bool) throws -> any DeviceKey {
        let name = key(soft: soft)
        if let data = store.get(name) {
            if soft, let k = try? SoftDeviceKey(rawRepresentation: data) { return k }
            if !soft, let k = try? SecureEnclaveDeviceKey(dataRepresentation: data) { return k }
        }
        let made: any DeviceKey = soft ? SoftDeviceKey() : try SecureEnclaveDeviceKey()
        try store.set(name, made.storedRepresentation)
        return made
    }
}
