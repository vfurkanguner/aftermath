import Foundation
import Network

/// The e2e rig's rendezvous (iPhone spec §10, `e2e/helpers/ios-sim.ts`): Playwright drives the host,
/// this test drives the phone, and the two take turns through a tiny HTTP server Playwright runs on
/// the Mac's loopback (the simulator shares it). The phone `say`s what it reached (`POST
/// /phone/<key>`, the body a value) and `hear`s the host's go-ahead (`GET /host/<key>`, held until
/// Playwright says it). Its address and the flow's fixed values come from the test environment
/// (`TEST_RUNNER_<NAME>` on the xcodebuild command line arrives here as `<NAME>`).
///
/// Plain TCP through Network.framework: App Transport Security does not apply to it, so the UI
/// test runner needs no ATS exception to reach a plain-HTTP loopback port.
struct Rig {
    static let addressKey = "AFTERMATH_RIG"

    let host: String
    let port: UInt16

    enum Failure: Error, CustomStringConvertible {
        case missing(String)
        case badAddress(String)
        case timedOut(String)
        case status(Int, String)
        case malformed(String)

        var description: String {
            switch self {
            case let .missing(name): return "the test environment has no \(name) (run through e2e/ios, not from Xcode)"
            case let .badAddress(a): return "\(Rig.addressKey) is not host:port: \(a)"
            case let .timedOut(what): return "the rig did not answer \(what) in time"
            case let .status(code, what): return "the rig answered \(code) to \(what)"
            case let .malformed(what): return "the rig's answer to \(what) is not HTTP"
            }
        }
    }

    /// A value the rig put in the test environment.
    static func env(_ name: String) throws -> String {
        guard let value = ProcessInfo.processInfo.environment[name], !value.isEmpty else { throw Failure.missing(name) }
        return value
    }

    static func fromEnvironment() throws -> Rig {
        let address = try env(addressKey)
        guard let colon = address.lastIndex(of: ":"), let port = UInt16(address[address.index(after: colon)...]) else {
            throw Failure.badAddress(address)
        }
        return Rig(host: String(address[..<colon]), port: port)
    }

    /// Tells Playwright the phone reached `key`.
    func say(_ key: String, _ value: String = "") async throws {
        let body = Data(value.utf8)
        let (status, _) = try await exchange(method: "POST", path: "/phone/\(key)", body: body, timeout: 30)
        guard status == 200 else { throw Failure.status(status, "say \(key)") }
    }

    /// Waits for Playwright's `key` and returns its value.
    func hear(_ key: String, timeout: TimeInterval = 120) async throws -> String {
        let ms = Int(timeout * 1000)
        let (status, body) = try await exchange(method: "GET", path: "/host/\(key)?ms=\(ms)", body: Data(), timeout: timeout + 10)
        guard status == 200 else { throw Failure.status(status, "hear \(key)") }
        return String(decoding: body, as: UTF8.self)
    }

    private func exchange(method: String, path: String, body: Data, timeout: TimeInterval) async throws -> (Int, Data) {
        var request = Data("\(method) \(path) HTTP/1.0\r\nHost: \(host):\(port)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8)
        request.append(body)
        let raw = try await Exchange(host: host, port: port, request: request, timeout: timeout, what: "\(method) \(path)").run()
        return try Self.parse(raw, what: "\(method) \(path)")
    }

    static func parse(_ raw: Data, what: String) throws -> (Int, Data) {
        let separator = Data("\r\n\r\n".utf8)
        guard let split = raw.range(of: separator) else { throw Failure.malformed(what) }
        let head = String(decoding: raw[..<split.lowerBound], as: UTF8.self)
        let parts = head.split(separator: " ", maxSplits: 2)
        guard parts.count >= 2, parts[0].hasPrefix("HTTP/"), let status = Int(parts[1]) else { throw Failure.malformed(what) }
        return (status, Data(raw[split.upperBound...]))
    }
}

/// One request, read until the server closes (HTTP/1.0, `Connection: close`).
private final class Exchange: @unchecked Sendable {
    private let connection: NWConnection
    private let request: Data
    private let timeout: TimeInterval
    private let what: String
    private let queue = DispatchQueue(label: "aftermath.e2e.rig")
    private var buffer = Data()
    private var continuation: CheckedContinuation<Data, Error>?

    init(host: String, port: UInt16, request: Data, timeout: TimeInterval, what: String) {
        connection = NWConnection(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        self.request = request
        self.timeout = timeout
        self.what = what
    }

    func run() async throws -> Data {
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Data, Error>) in
            queue.async {
                self.continuation = c
                self.connection.stateUpdateHandler = { [self] state in
                    switch state {
                    case .ready: send()
                    case let .failed(error): finish(.failure(error))
                    case let .waiting(error): finish(.failure(error))
                    default: break
                    }
                }
                self.connection.start(queue: self.queue)
                self.queue.asyncAfter(deadline: .now() + self.timeout) { self.finish(.failure(Rig.Failure.timedOut(self.what))) }
            }
        }
    }

    private func send() {
        connection.send(content: request, completion: .contentProcessed { [self] error in
            if let error { finish(.failure(error)) } else { receive() }
        })
    }

    private func receive() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [self] data, _, complete, error in
            if let data { buffer.append(data) }
            if let error { finish(.failure(error)); return }
            if complete { finish(.success(buffer)) } else { receive() }
        }
    }

    /// Runs on `queue`: the first outcome wins.
    private func finish(_ result: Result<Data, Error>) {
        guard let c = continuation else { return }
        continuation = nil
        connection.cancel()
        c.resume(with: result)
    }
}
