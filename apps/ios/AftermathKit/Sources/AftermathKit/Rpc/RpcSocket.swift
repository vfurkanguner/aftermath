import Foundation

/// A text WebSocket as the RPC client and the pairing session use it. The app's is
/// `URLSessionWebSocketTask`; tests script their own.
public protocol TextSocket: AnyObject, Sendable {
    func send(_ text: String) async throws
    /// The next text frame; throws once the socket is closed.
    func receive() async throws -> String
    func close()
    /// When bytes last came, also in the middle of a frame; nil when the socket can't tell.
    var lastBytes: ContinuousClock.Instant? { get }
}

public extension TextSocket {
    var lastBytes: ContinuousClock.Instant? { nil }
}

public enum SocketError: Error, Equatable, Sendable {
    case closed
    case binaryFrame
    /// The upgrade was refused (`401`, `Aftermath-Refusal: unpaired`, …).
    case refused(status: Int, refusal: String?)
}

/// `URLSessionWebSocketTask` as a `TextSocket`.
public final class URLSessionTextSocket: TextSocket, @unchecked Sendable {
    let task: URLSessionWebSocketTask

    public init(task: URLSessionWebSocketTask) {
        self.task = task
        task.maximumMessageSize = 16 * 1024 * 1024
        task.resume()
    }

    public func send(_ text: String) async throws {
        try await task.send(.string(text))
    }

    public func receive() async throws -> String {
        do {
            switch try await task.receive() {
            case let .string(s): return s
            case let .data(d): return String(decoding: d, as: UTF8.self)
            @unknown default: throw SocketError.binaryFrame
            }
        } catch {
            if let http = task.response as? HTTPURLResponse, http.statusCode != 101 {
                throw SocketError.refused(status: http.statusCode, refusal: http.value(forHTTPHeaderField: "Aftermath-Refusal"))
            }
            throw error
        }
    }

    public func close() {
        task.cancel(with: .normalClosure, reason: nil)
    }
}
