import CryptoKit
import Foundation
import Network

/// An ordered, reliable byte stream (a TCP connection, a Noise session over one, a test pipe).
/// `send` queues in call order and never blocks; a failure shows on the next `receive`.
public protocol ByteStream: AnyObject, Sendable {
    func send(_ data: Data)
    /// The next bytes, in order; empty once the peer ended the stream.
    func receive() async throws -> Data
    func close()
}

public enum StreamError: Error, Equatable, Sendable {
    case closed
    case connectFailed(String)
}

/// TCP through Network.framework (App Transport Security does not apply to it, so a plain-HTTP
/// LAN host needs no exception, and the bytes are Noise ciphertext anyway).
public final class TCPByteStream: ByteStream, @unchecked Sendable {
    let connection: NWConnection
    let queue = DispatchQueue(label: "co.getaftermath.ios.tcp")
    let lock = NSLock()
    var failure: Error?

    init(_ connection: NWConnection) { self.connection = connection }

    /// Connects to `host:port` within `timeout`.
    public static func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> TCPByteStream {
        guard let p = NWEndpoint.Port(rawValue: port) else { throw StreamError.connectFailed("bad port") }
        let tcp = NWProtocolTCP.Options()
        tcp.connectionTimeout = max(1, Int(timeout.rounded(.up)))
        tcp.noDelay = true
        let stream = TCPByteStream(NWConnection(host: NWEndpoint.Host(host), port: p, using: NWParameters(tls: nil, tcp: tcp)))
        try await stream.start(timeout: timeout)
        return stream
    }

    func start(timeout: TimeInterval) async throws {
        let once = Once()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                connection.stateUpdateHandler = { [connection] state in
                    switch state {
                    case .ready: once.run { c.resume() }
                    case let .waiting(e), let .failed(e):
                        once.run {
                            connection.cancel()
                            c.resume(throwing: StreamError.connectFailed(e.localizedDescription))
                        }
                    case .cancelled: once.run { c.resume(throwing: StreamError.closed) }
                    default: break
                    }
                }
                connection.start(queue: queue)
                queue.asyncAfter(deadline: .now() + timeout) { [connection] in
                    once.run {
                        connection.cancel()
                        c.resume(throwing: StreamError.connectFailed("timed out"))
                    }
                }
            }
        } onCancel: { [connection] in connection.cancel() }
    }

    public func send(_ data: Data) {
        connection.send(content: data, completion: .contentProcessed { [weak self] error in
            guard let self, let error else { return }
            self.lock.withLock { self.failure = self.failure ?? error }
        })
    }

    public func receive() async throws -> Data {
        if let failure = lock.withLock({ failure }) { throw failure }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Data, Error>) in
                connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, isComplete, error in
                    if let data, !data.isEmpty { c.resume(returning: data) }
                    else if let error { c.resume(throwing: error) }
                    else if isComplete { c.resume(returning: Data()) }
                    else { c.resume(throwing: StreamError.closed) }
                }
            }
        } onCancel: { [connection] in connection.cancel() }
    }

    public func close() { connection.cancel() }
}

/// Runs a closure at most once (a continuation resumed from several callbacks).
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func run(_ f: () -> Void) {
        let first = lock.withLock { () -> Bool in
            if done { return false }
            done = true
            return true
        }
        if first { f() }
    }
}

/// The host dropped the handshake (TCP connected, then nothing or a close): an unknown or revoked
/// static, or not this host's static. Noise spec: re-register once, then fail like an unreachable host.
public struct NoiseRefused: Error, Equatable, Sendable {
    public let why: String
}

/// When a sending direction rekeys (Noise spec "Framing"): after 2^20 messages or 1 hour.
public struct RekeyPolicy: Sendable {
    public var afterMessages: Int
    public var afterSeconds: TimeInterval
    public var now: @Sendable () -> Date

    public init(afterMessages: Int = 1 << 20, afterSeconds: TimeInterval = 3600, now: @escaping @Sendable () -> Date = { Date() }) {
        self.afterMessages = afterMessages
        self.afterSeconds = afterSeconds
        self.now = now
    }
}

/// A Noise transport over a `ByteStream` (Noise spec "Framing"): every message is
/// `uint16 BE length ‖ bytes`; a transport message's plaintext is `type(1) ‖ data`, type 0 data,
/// type 1 rekey. Any bad length, failed decryption or unknown type ends the stream, sending nothing.
public final class NoiseStream: ByteStream, @unchecked Sendable {
    static let typeData: UInt8 = 0
    static let typeRekey: UInt8 = 1
    /// The most data one transport message carries.
    public static let maxData = Noise.maxMessage - Noise.tagLen - 1

    let inner: ByteStream
    let session: NoiseSession
    let rekey: RekeyPolicy
    let sendLock = NSLock()
    var sentSinceRekey = 0
    var sendKeyAt: Date
    /// Read side: only `receive` touches it (one reader at a time).
    var buffered: Data
    var readOffset: Int = 0
    var dead = false

    init(inner: ByteStream, session: NoiseSession, leftover: Data, rekey: RekeyPolicy) {
        self.inner = inner
        self.session = session
        self.rekey = rekey
        buffered = leftover
        sendKeyAt = rekey.now()
    }

    /// Cursor-based frame extraction from `buffered` (amortized O(1) instead of O(K^2) tail copies).
    private func takeNextFrame() -> Data? {
        let avail = buffered.count - readOffset
        guard avail >= 2 else { return nil }
        let b = buffered.startIndex + readOffset
        let len = Int(buffered[b]) << 8 | Int(buffered[b + 1])
        guard avail >= 2 + len else { return nil }
        let frame = Data(buffered[(b + 2) ..< (b + 2 + len)])
        readOffset += 2 + len
        if readOffset == buffered.count {
            buffered.removeAll(keepingCapacity: buffered.count <= 65_536)
            readOffset = 0
        } else if readOffset >= 32_768 {
            buffered = Data(buffered[(buffered.startIndex + readOffset)...])
            readOffset = 0
        }
        return frame
    }

    static func frame(_ body: Data) -> Data {
        var out = Data([UInt8(body.count >> 8), UInt8(body.count & 0xFF)])
        out.append(body)
        return out
    }

    /// One whole frame from the front of `buf`, or nil until it is complete.
    static func takeFrame(_ buf: inout Data) -> Data? {
        guard buf.count >= 2 else { return nil }
        let b = buf.startIndex
        let len = Int(buf[b]) << 8 | Int(buf[b + 1])
        guard buf.count >= 2 + len else { return nil }
        let frame = Data(buf[(b + 2) ..< (b + 2 + len)])
        buf = Data(buf[(b + 2 + len)...])
        return frame
    }

    /// The phone's side: message 1, then message 2, over a freshly connected `inner`. Any failure
    /// closes `inner` and throws `NoiseRefused`.
    public static func initiate(_ inner: ByteStream, prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, rs: Data, timeout: TimeInterval, rekey: RekeyPolicy = RekeyPolicy()) async throws -> NoiseStream {
        try await initiate(inner, prologue: prologue, s: s, rs: rs, payload: Data(), timeout: timeout, rekey: rekey).stream
    }

    /// As `initiate`, with `payload` in message 1 (encrypted to the host's static, bound to ours:
    /// an account admission) and message 2's payload returned (the host's answer, empty when it
    /// already knew our static).
    public static func initiate(_ inner: ByteStream, prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, rs: Data, payload: Data, timeout: TimeInterval, rekey: RekeyPolicy = RekeyPolicy()) async throws -> (stream: NoiseStream, reply: Data) {
        do {
            var hs = try NoiseIKInitiator(prologue: prologue, s: s, rs: rs)
            inner.send(frame(try hs.writeMessage1(payload)))
            // The deadline closes the stream, which ends a pending read on any `ByteStream` (a
            // cancelled task alone would not wake one that ignores cancellation).
            let deadline = Task {
                try await Task.sleep(for: .seconds(timeout))
                inner.close()
            }
            defer { deadline.cancel() }
            let (m2, rest) = try await readFrame(inner, Data())
            let (reply, session) = try hs.readMessage2(m2)
            return (NoiseStream(inner: inner, session: session, leftover: rest, rekey: rekey), reply)
        } catch {
            inner.close()
            if let refused = error as? NoiseRefused { throw refused }
            throw NoiseRefused(why: "\(error)")
        }
    }

    /// The tests' host side (the real one is `noise-duplex.ts`): `authorize` sees the phone's static.
    static func respond(_ inner: ByteStream, prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, authorize: (Data) -> Bool, rekey: RekeyPolicy = RekeyPolicy()) async throws -> NoiseStream {
        do {
            let (m1, rest) = try await readFrame(inner, Data())
            guard m1.count == Noise.message1Bytes else { throw NoiseRefused(why: "bad message 1") }
            var hs = NoiseIKResponder(prologue: prologue, s: s)
            let (_, remote) = try hs.readMessage1(m1)
            guard authorize(remote) else { throw NoiseRefused(why: "unknown static") }
            let (m2, session) = try hs.writeMessage2()
            inner.send(frame(m2))
            return NoiseStream(inner: inner, session: session, leftover: rest, rekey: rekey)
        } catch {
            inner.close()
            throw error
        }
    }

    /// The tests' host side of an account admission: `admit` sees the phone's static and message
    /// 1's payload and answers message 2's payload, or nil to drop the handshake.
    static func respond(_ inner: ByteStream, prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, admit: (Data, Data) -> Data?) async throws -> NoiseStream {
        do {
            let (m1, rest) = try await readFrame(inner, Data())
            var hs = NoiseIKResponder(prologue: prologue, s: s)
            let (payload, remote) = try hs.readMessage1(m1)
            guard let answer = admit(remote, payload) else { throw NoiseRefused(why: "not admitted") }
            let (m2, session) = try hs.writeMessage2(answer)
            inner.send(frame(m2))
            return NoiseStream(inner: inner, session: session, leftover: rest, rekey: RekeyPolicy())
        } catch {
            inner.close()
            throw error
        }
    }

    static func readFrame(_ inner: ByteStream, _ initial: Data) async throws -> (Data, Data) {
        var buf = initial
        while true {
            if let f = takeFrame(&buf) { return (f, buf) }
            let chunk = try await inner.receive()
            if chunk.isEmpty { throw NoiseRefused(why: "closed during the handshake") }
            buf.append(chunk)
        }
    }

    func sealed(_ type: UInt8, _ data: Data) throws -> Data {
        var plain = Data([type])
        plain.append(data)
        return Self.frame(try session.send.encrypt(ad: Data(), plain))
    }

    public func send(_ data: Data) {
        guard !data.isEmpty else { return }
        // Encrypt and queue under one lock: the wire order is the nonce order.
        sendLock.withLock {
            var out = Data()
            do {
                var at = 0
                while at < data.count {
                    if sentSinceRekey >= rekey.afterMessages || rekey.now().timeIntervalSince(sendKeyAt) >= rekey.afterSeconds {
                        out.append(try sealed(Self.typeRekey, Data()))
                        session.send.rekey()
                        sentSinceRekey = 0
                        sendKeyAt = rekey.now()
                    }
                    let end = min(data.count, at + Self.maxData)
                    out.append(try sealed(Self.typeData, data.subdata(in: (data.startIndex + at) ..< (data.startIndex + end))))
                    sentSinceRekey += 1
                    at = end
                }
            } catch {
                inner.close()
                return
            }
            inner.send(out)
        }
    }

    public func receive() async throws -> Data {
        while true {
            if dead { throw StreamError.closed }
            if let frame = takeNextFrame() {
                let plain: Data
                do { plain = try session.recv.decrypt(ad: Data(), frame) } catch {
                    fail()
                    throw StreamError.closed
                }
                let type = plain.first
                if type == Self.typeRekey, plain.count == 1 {
                    session.recv.rekey()
                    continue
                }
                guard type == Self.typeData else {
                    fail()
                    throw StreamError.closed
                }
                if plain.count > 1 { return Data(plain.dropFirst()) }
                continue
            }
            let chunk = try await inner.receive()
            if chunk.isEmpty {
                // A torn frame at the end is an error; a clean end is the end.
                if readOffset < buffered.count { fail(); throw StreamError.closed }
                return Data()
            }
            buffered.append(chunk)
        }
    }

    func fail() {
        dead = true
        inner.close()
        session.recv.destroy()
    }

    public func close() {
        inner.close()
        sendLock.withLock { session.send.destroy() }
    }
}
