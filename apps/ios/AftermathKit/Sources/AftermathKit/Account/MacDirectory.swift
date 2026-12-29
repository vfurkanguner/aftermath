import Foundation

/// A Mac of the account, as the Worker's directory lists it (`GET /directory/macs`): public key and
/// routes only. Its Noise static pins the connection; its routes are hints.
public struct DirectoryMac: Codable, Equatable, Sendable, Identifiable {
    public let hostId: String
    public let name: String
    /// The Mac's Noise static, base64url X25519.
    public let noisePub: String
    /// `address:port`, as the Mac wrote them (LAN, then tailnet); a cloud host's as `CloudRoute` has it.
    public let routes: [String]
    /// When the Mac last refreshed its row (seconds since 1970).
    public let updatedAt: Int

    public var id: String { hostId }

    public init(hostId: String, name: String, noisePub: String, routes: [String], updatedAt: Int) {
        self.hostId = hostId
        self.name = name
        self.noisePub = noisePub
        self.routes = routes
        self.updatedAt = updatedAt
    }
}

public enum MacDirectory {
    /// `{ macs: [...] }`. A row this app cannot use (no valid Noise key, or no route when
    /// `allowEmptyRoutes` is false) is left out rather than failing the list; a body that is not
    /// the list throws. When signed in with relay tickets, `allowEmptyRoutes: true` lets Macs
    /// reachable only via relay appear.
    public static func parse(_ data: Data, allowEmptyRoutes: Bool = false) throws -> [DirectoryMac] {
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let rows = m["macs"] as? [Any] else {
            throw AccountError.badAnswer
        }
        return rows.compactMap { raw in
            guard let r = raw as? [String: Any],
                  let hostId = r["hostId"] as? String, !hostId.isEmpty,
                  let noisePub = r["noisePub"] as? String, NoiseKeys.pubBytes(noisePub) != nil
            else { return nil }
            let name = (r["name"] as? String).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Mac"
            var routes: [String] = []
            for route in (r["routes"] as? [Any] ?? []).compactMap({ $0 as? String }).map({ CloudRoute.parse($0) ?? $0 }) where isRoute(route) && !routes.contains(route) {
                routes.append(route)
            }
            guard allowEmptyRoutes || !routes.isEmpty else { return nil }
            let updatedAt = (r["updatedAt"] as? NSNumber)?.intValue ?? 0
            return DirectoryMac(hostId: hostId, name: name, noisePub: noisePub, routes: routes, updatedAt: updatedAt)
        }
    }

    /// `address:port` with a port in range (IPv6 in brackets).
    public static func isRoute(_ text: String) -> Bool {
        guard !text.contains("/"), !text.contains("@"), let c = URLComponents(string: "http://\(text)"),
              let host = c.host, !host.isEmpty, let port = c.port, (1 ... 65535).contains(port), c.path.isEmpty
        else { return false }
        return true
    }
}

/// One row of "Your Macs": a directory Mac, and whether this iPhone already reaches it.
public struct MacListEntry: Equatable, Sendable, Identifiable {
    public enum Status: Equatable, Sendable {
        /// Not on this iPhone yet: Connect admits it with the account.
        case new
        /// Already on this iPhone (by the account or a QR pairing).
        case added
    }

    public let mac: DirectoryMac
    public let status: Status

    public var id: String { mac.hostId }

    /// The account's Macs, newest first, each marked by whether this iPhone already has it.
    public static func entries(_ macs: [DirectoryMac], paired: [PairedHost]) -> [MacListEntry] {
        let known = Set(paired.map(\.hostId))
        return macs
            .sorted { $0.updatedAt != $1.updatedAt ? $0.updatedAt > $1.updatedAt : $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            .map { MacListEntry(mac: $0, status: known.contains($0.hostId) ? .added : .new) }
    }
}
