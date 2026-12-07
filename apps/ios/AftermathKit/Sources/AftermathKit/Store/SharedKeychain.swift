import Foundation

/// The Keychain group the app and its Notification Service Extension share (iPhone spec §6.2): the
/// paired hosts and their push keys live there, so the extension can open a push. The group comes
/// from the bundle's `AftermathKeychainGroup` (`$(AppIdentifierPrefix)co.getaftermath.ios.shared`);
/// the device's signing key stays in the app's own items.
public enum SharedKeychain {
    public static let infoKey = "AftermathKeychainGroup"

    public static func group(bundle: Bundle = .main) -> String? {
        guard let g = bundle.object(forInfoDictionaryKey: infoKey) as? String, !g.isEmpty, !g.hasPrefix("$(") else { return nil }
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
}

extension HostStore {
    /// Copies the hosts and push keys an older build kept in `legacy` (the app's own items) into
    /// this store, once; the originals stay (deleting without a group would reach the copies too).
    public func adopt(from legacy: SecretStore) {
        lock.withLock {
            guard store.get(Self.hostsKey) == nil, let data = legacy.get(Self.hostsKey) else { return }
            try? store.set(Self.hostsKey, data)
            for host in read() {
                if let key = legacy.get(pushKeyKey(host.hostId)) { try? store.set(pushKeyKey(host.hostId), key) }
            }
        }
    }
}
