import CryptoKit
import Foundation

/// What a button outside the app does (spec §6.4: a notification's Approve or Deny, a Live Activity's
/// or a widget's buttons), and the phone's Live Activity tokens: one signed `POST /rpc-once` to the
/// host, tried on each of its routes (last good first). Never approve-always.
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

    public enum Call: Equatable, Sendable {
        case respond(threadId: String, requestId: String, decision: Decision)
        /// An offered answer, by its place.
        case answer(threadId: String, requestId: String, choice: Int)
        case interrupt(threadId: String)
        /// Goes on after a failed turn, if that is still the thread's last.
        case tryAgain(threadId: String, turnId: String)
        /// The token that lets the host start a Live Activity.
        case liveStart(token: String)
        /// The token of the one that shows; nil: it is gone.
        case live(token: String?)

        var tag: String {
            switch self {
            case .respond: return RpcTag.respondToApproval
            case .answer: return "AnswerQuestion"
            case .interrupt: return RpcTag.interruptTurn
            case .tryAgain: return "TryAgain"
            case .liveStart, .live: return RpcTag.setLiveActivity
            }
        }

        var payload: [String: Any] {
            switch self {
            case let .respond(threadId, requestId, decision): return ["threadId": threadId, "requestId": requestId, "decision": decision.rawValue]
            case let .answer(threadId, requestId, choice): return ["threadId": threadId, "requestId": requestId, "choice": choice]
            case let .interrupt(threadId): return ["threadId": threadId]
            case let .tryAgain(threadId, turnId): return ["threadId": threadId, "turnId": turnId]
            case let .liveStart(token): return ["startToken": token]
            case let .live(token): return ["token": token ?? NSNull()]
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

    public static func body(_ call: Call) throws -> Data {
        try JSONSerialization.data(withJSONObject: ["tag": call.tag, "payload": call.payload], options: [.sortedKeys])
    }

    /// The signed request for one route (`address:port`).
    /// The signature covers the path and query, not the body: the body's SHA-256 goes in the signed
    /// query (`?b=`), so nobody on the path can turn a Deny into an Approve.
    public static func request(route: String, signer: RequestSigner, call: Call) throws -> URLRequest {
        let body = try body(call)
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

    public static func send(host: PairedHost, key: any DeviceKey, call: Call, includeRelay: Bool = false, post: Post) async -> Outcome {
        let signer = RequestSigner(hostId: host.hostId, deviceId: host.deviceId, key: key)
        var routes = host.dialOrder
        if includeRelay, host.hostNoisePub != nil, !host.isCloud, !routes.contains(RelayRoute.route) {
            routes.append(RelayRoute.route)
        }
        for route in routes {
            // A fresh signature (and nonce) per attempt: a nonce is good for one request only.
            guard let request = try? self.request(route: route, signer: signer, call: call) else { continue }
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
