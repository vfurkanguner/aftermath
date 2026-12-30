import Foundation

/// How the phone reaches a host on a route (`host:port`): over the LAN or over the owner's tailnet
/// (Tailscale: a `100.64.0.0/10` address, its `fd7a:115c:a1e0::/48` IPv6 range, or a MagicDNS
/// `*.ts.net` name), or through its relay room (AFT-546: `RelayRoute`). Shown as a chip on the host's card.
public enum RouteKind: String, Equatable, Sendable {
    case lan
    case tailnet
    case relay
    /// AFT-551: a relay dial that punched a direct path through the NATs (`RelayRoute.directRoute`).
    case direct
    /// A cloud host's own address (`CloudRoute`).
    case cloud

    /// The chip's words.
    public var label: String {
        switch self {
        case .lan: return "LAN"
        case .tailnet: return "Tailscale"
        case .relay: return "Relayed"
        case .direct: return "Direct"
        case .cloud: return "Cloud"
        }
    }

    public init(route: String) {
        let host = Self.host(of: route).lowercased()
        if host == RelayRoute.host {
            self = .relay
            return
        }
        if host == RelayRoute.directHost {
            self = .direct
            return
        }
        if CloudRoute.isCloud(route) {
            self = .cloud
            return
        }
        if host.hasSuffix(".ts.net") || host.hasPrefix("fd7a:115c:a1e0:") {
            self = .tailnet
            return
        }
        let parts = host.split(separator: ".").compactMap { UInt8($0) }
        if parts.count == 4, parts[0] == 100, (64 ... 127).contains(parts[1]) {
            self = .tailnet
        } else {
            self = .lan
        }
    }

    /// The host part of `host:port`, `[v6]:port` or a bare host.
    static func host(of route: String) -> String {
        if route.hasPrefix("["), let end = route.firstIndex(of: "]") {
            return String(route[route.index(after: route.startIndex) ..< end])
        }
        if route.filter({ $0 == ":" }).count == 1, let colon = route.lastIndex(of: ":") {
            return String(route[..<colon])
        }
        return route
    }
}
