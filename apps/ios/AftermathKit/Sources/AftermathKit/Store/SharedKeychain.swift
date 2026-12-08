import Foundation

/// The Keychain group the app and its Notification Service Extension share (iPhone spec §6.2): the
/// paired hosts and their push keys live there, so the extension can open a push. The group comes
/// from the bundle's `AftermathKeychainGroup` (`$(AppIdentifierPrefix)co.getaftermath.ios.shared`);
/// the device's signing key stays in the app's own items (`AftermathKeychainOwnGroup`).
public enum SharedKeychain {
    public static let infoKey = "AftermathKeychainGroup"
    public static let ownInfoKey = "AftermathKeychainOwnGroup"

    public static func group(bundle: Bundle = .main) -> String? {
        groupValue(bundle.object(forInfoDictionaryKey: infoKey))
    }

    public static func ownGroup(bundle: Bundle = .main) -> String? {
        groupValue(bundle.object(forInfoDictionaryKey: ownInfoKey))
    }

    static func groupValue(_ raw: Any?) -> String? {
        guard let g = raw as? String, !g.isEmpty, !g.hasPrefix("$(") else { return nil }
        return g
    }

    /// The shared store, or the app's own when the group is not set up (an unsigned build): a probe
    /// write decides, so pairing never fails for want of the group.
    public static func store(bundle: Bundle = .main) -> SecretStore {
        guard let g = group(bundle: bundle) else { return KeychainStore() }
        let shared = KeychainStore(accessGroup: g)
        let probe = "probe.shared"
        do {
            try shared.set(probe, Data([1]))
            shared.delete(probe)
            return shared
        } catch {
            return KeychainStore()
        }
    }

    /// The items an older build kept in the app's own group, for `HostStore.adopt`: scoped to that
    /// group, so deleting them never reaches the shared copies. Nil when `shared` is not a group of
    /// its own (it fell back to the app's items: nothing to move) or the own group is not known.
    public static func legacy(shared: SecretStore, ownGroup: String?) -> SecretStore? {
        guard let ownGroup, let shared = shared as? KeychainStore, let group = shared.accessGroup, group != ownGroup else { return nil }
        return KeychainStore(service: shared.service, accessGroup: ownGroup)
    }
}

extension HostStore {
    /// Moves the hosts and push keys an older build kept in `legacy` (the app's own group, scoped:
    /// see `SharedKeychain.legacy`) into this store. The hosts are copied once — a later pairing here
    /// is never overwritten. Each legacy push key is then deleted: copied first when its host is still
    /// paired here and has none, dropped when the host was unpaired since, so no push secret outlives
    /// its pairing. A copy that fails keeps its original (and the legacy host list) for the next launch.
    public func adopt(from legacy: SecretStore) {
        lock.withLock {
            guard let data = legacy.get(Self.hostsKey) else { return }
            if store.get(Self.hostsKey) == nil {
                guard (try? store.set(Self.hostsKey, data)) != nil else { return }
            }
            let paired = Set(read().map(\.hostId))
            var moved = true
            for host in Self.decode(data) {
                let k = pushKeyKey(host.hostId)
                guard let key = legacy.get(k) else { continue }
                if paired.contains(host.hostId), store.get(k) == nil, (try? store.set(k, key)) == nil {
                    moved = false
                    continue
                }
                legacy.delete(k)
            }
            if moved { legacy.delete(Self.hostsKey) }
        }
    }
}
