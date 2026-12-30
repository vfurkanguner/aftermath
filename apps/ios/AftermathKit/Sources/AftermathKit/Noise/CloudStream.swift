import Foundation

/// A cloud host's route. The directory lists it as `wss://<name>/noise?kind=cloud`; the phone keeps it
/// as `<name>:443` like every other route. A Mac listens on a high port, so 443 always means a cloud
/// host: a WebSocket over TLS that carries the same Noise session as TCP does on the LAN.
public enum CloudRoute {
    public static let port: UInt16 = 443

    /// `<name>:443` for the directory's `wss` address; nil for anything else.
    public static func parse(_ text: String) -> String? {
        guard let c = URLComponents(string: text), c.scheme == "wss", c.path == "/noise", c.user == nil, c.password == nil,
              let host = c.host, !host.isEmpty, c.port == nil || c.port == Int(port)
        else { return nil }
        return "\(host):\(port)"
    }

    public static func isCloud(_ route: String) -> Bool {
        let host = RouteKind.host(of: route).lowercased()
        return route.hasSuffix(":\(port)") && host != RelayRoute.host && host != RelayRoute.directHost
    }

    static func url(host: String) -> URL? {
        var c = URLComponents()
        c.scheme = "wss"
        c.host = host
        c.path = "/noise"
        c.queryItems = [URLQueryItem(name: "kind", value: "cloud")]
        return c.url
    }
}

/// Opens the WebSocket to a cloud host as a plain byte stream (binary messages both ways).
enum CloudByteStream {
    /// The host may write a long answer as one message.
    static let maxMessage = 8 * 1024 * 1024

    static func connect(_ url: URL, timeout: TimeInterval, session: URLSession = .shared) async throws -> ByteStream {
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.networkServiceType = .responsiveData
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = maxMessage
        task.resume()
        // The answered ping says it is open: a host that is asleep fails here, as a TCP dial does.
        guard await opened(task, within: timeout) else {
            task.cancel(with: .goingAway, reason: nil)
            throw StreamError.connectFailed("the cloud host did not answer")
        }
        // Nobody bills these by the message: nothing waits to be sent together.
        return RelayByteStream(task: task, inbox: RelayInbox(task: task), delay: 0)
    }

    private static func opened(_ task: URLSessionWebSocketTask, within: TimeInterval) async -> Bool {
        final class Once: @unchecked Sendable {
            private let lock = NSLock()
            private var waiting: CheckedContinuation<Bool, Never>?
            init(_ c: CheckedContinuation<Bool, Never>) { waiting = c }
            func answer(_ ok: Bool) {
                lock.lock()
                let c = waiting
                waiting = nil
                lock.unlock()
                c?.resume(returning: ok)
            }
        }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { c in
                let once = Once(c)
                task.sendPing { error in once.answer(error == nil) }
                DispatchQueue.global().asyncAfter(deadline: .now() + within) { once.answer(false) }
            }
        } onCancel: {
            task.cancel()
        }
    }
}
