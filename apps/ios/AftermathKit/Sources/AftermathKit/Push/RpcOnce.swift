import CryptoKit
import Foundation

/// A notification's Approve or Deny (spec §6.4): one signed `POST /rpc-once` to the host, tried on
/// each of its routes (last good first). Never approve-always.
public enum RpcOnce {
    public enum Decision: String, Sendable {
        case approve, deny

        public init?(action: String) {
            switch action {
            case PushWire.actionApprove: self = .approve
            case PushWire.actionDeny: self = .deny
            default: return nil
            }
        }
    }

    public enum Outcome: Equatable, Sendable {
        case answered
        /// The host answered but refused (the approval was already answered, access removed, …).
        case refused(String)
        /// No route answered.
        case unreachable
    }

    public static let timeout: TimeInterval = 10

    public static func body(threadId: String, requestId: String, decision: Decision) throws -> Data {
        let json: [String: Any] = ["tag": "RespondToApproval", "payload": ["threadId": threadId, "requestId": requestId, "decision": decision.rawValue]]
        return try JSONSerialization.data(withJSONObject: json, options: [.sortedKeys])
    }

    /// The signed request for one route (`address:port`).
    /// The signature covers the path and query, not the body: the body's SHA-256 goes in the signed
    /// query (`?b=`), so nobody on the path can turn a Deny into an Approve.
    public static func request(route: String, signer: RequestSigner, threadId: String, requestId: String, decision: Decision) throws -> URLRequest {
        let body = try body(threadId: threadId, requestId: requestId, decision: decision)
        let digest = Base64URL.encode(Data(SHA256.hash(data: body)))
        guard let url = URL(string: "http://\(route)\(PushWire.rpcOncePath)?\(PushWire.rpcOnceDigestParam)=\(digest)") else { throw PairingError.malformed }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        try signer.sign(&request)
        return request
    }

    public typealias Post = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    public static func send(host: PairedHost, key: any DeviceKey, threadId: String, requestId: String, decision: Decision, includeRelay: Bool = false, post: Post) async -> Outcome {
        let signer = RequestSigner(hostId: host.hostId, deviceId: host.deviceId, key: key)
        var routes = host.dialOrder
        if includeRelay, host.hostNoisePub != nil, !host.isCloud, !routes.contains(RelayRoute.route) {
            routes.append(RelayRoute.route)
        }
        for route in routes {
            // A fresh signature (and nonce) per attempt: a nonce is good for one request only.
            guard let request = try? self.request(route: route, signer: signer, threadId: threadId, requestId: requestId, decision: decision) else { continue }
            guard let (data, response) = try? await post(request) else { continue }
            if response.statusCode == 200 { return .answered }
            // 401: not this host's key here (or a stranger on the address); try the next route.
            if response.statusCode == 401 { continue }
            let tag = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            return .refused(tag ?? "HTTP \(response.statusCode)")
        }
        return .unreachable
    }

    /// How to post to `host` (Noise spec): inside a Noise session once this pairing registered its
    /// static, `plain` before (the host's "iPhone transition"). A registered host whose static was
    /// lost is never posted to in plaintext: the connection registers again first.
    public static func post(for host: PairedHost, noise: NoiseSetup, plain: @escaping Post) -> Post {
        guard host.hostNoisePub != nil else { return plain }
        guard let secure = noise.transport(for: host) else { return { _ in throw NoiseRefused(why: "no static") } }
        return { request in try await secure.fetch(request) }
    }

    /// `URLSession`'s POST, for the app.
    public static func urlSessionPost(_ session: URLSession = URLSession(configuration: .ephemeral)) -> Post {
        { request in
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw PairingError.malformed }
            return (data, http)
        }
    }
}
