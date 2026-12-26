import CryptoKit
import Foundation

/*
 * HTTP/1.1 and WebSocket (RFC 6455) clients over a `ByteStream`, for the requests `URLSession`
 * cannot carry: inside a Noise session. Just what the host's LAN app needs: one request per
 * connection (`Connection: close`), bodies by `Content-Length`, chunked or until the end; a text
 * WebSocket with ping/pong and close.
 */

public enum StreamHTTPError: Error, Equatable, Sendable {
    case malformed
    case tooLarge
    case truncated
}

/// Reads a stream with a read-cursor buffer (the bytes after a response head belong to what follows).
/// Uses an advancing `offset` cursor with amortized compaction instead of copying `dropFirst` per read.
final class StreamReader: @unchecked Sendable {
    let stream: ByteStream
    var buffer: Data
    var offset: Int = 0
    private let clock = NSLock()
    private var heard: ContinuousClock.Instant?
    /// When the last bytes came (read from other threads).
    var lastBytes: ContinuousClock.Instant? { clock.withLock { heard } }

    private static let compactThreshold = 64 * 1024

    init(_ stream: ByteStream, buffer: Data = Data()) {
        self.stream = stream
        self.buffer = buffer
    }

    var available: Int { buffer.count - offset }

    private func compactIfNeeded() {
        if offset == buffer.count {
            if buffer.count > Self.compactThreshold * 4 {
                buffer = Data()
            } else {
                buffer.removeAll(keepingCapacity: true)
            }
            offset = 0
        } else if offset >= Self.compactThreshold, offset * 2 >= buffer.count {
            buffer.removeSubrange(buffer.startIndex ..< buffer.startIndex + offset)
            offset = 0
        }
    }

    /// More bytes into the buffer; false at the end of the stream.
    func fill() async throws -> Bool {
        let chunk = try await stream.receive()
        if chunk.isEmpty { return false }
        clock.withLock { heard = .now }
        buffer.append(chunk)
        return true
    }

    func take(_ n: Int) -> Data {
        let start = buffer.startIndex + offset
        let out = Data(buffer[start ..< start + n])
        offset += n
        compactIfNeeded()
        return out
    }

    /// Bytes up to (and dropping) `separator`; nil when the stream ends first.
    /// Searches incrementally across chunks so repeated `fill()` calls never re-scan from byte 0.
    func until(_ separator: Data, max: Int) async throws -> Data? {
        let sepCount = separator.count
        var scanFrom = offset
        while true {
            let searchStart = buffer.startIndex + scanFrom
            let end = buffer.endIndex
            if searchStart < end, let r = buffer.range(of: separator, in: searchStart ..< end) {
                let start = buffer.startIndex + offset
                let head = Data(buffer[start ..< r.lowerBound])
                offset = r.upperBound - buffer.startIndex
                compactIfNeeded()
                return head
            }
            if available > max { throw StreamHTTPError.tooLarge }
            // Keep `sepCount - 1` trailing bytes in the next scan window in case `separator` splits across chunks.
            scanFrom = Swift.max(offset, buffer.count - Swift.max(0, sepCount - 1))
            if try await !fill() { return nil }
        }
    }

    func exactly(_ n: Int) async throws -> Data {
        while available < n {
            if try await !fill() { throw StreamHTTPError.truncated }
        }
        return take(n)
    }

    func toEnd(max: Int) async throws -> Data {
        while try await fill() {
            if available > max { throw StreamHTTPError.tooLarge }
        }
        return take(available)
    }
}

public enum StreamHTTP {
    static let crlf = Data("\r\n".utf8)
    static let headEnd = Data("\r\n\r\n".utf8)
    static let maxHead = 64 * 1024
    public static let maxBody = 64 * 1024 * 1024

    struct Head {
        let status: Int
        /// Names as sent; look up with `value(_:)`.
        let headers: [String: String]

        func value(_ name: String) -> String? {
            headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
        }
    }

    static func requestBytes(method: String, pathAndQuery: String, authority: String, headers: [String: String], body: Data?) -> Data {
        var lines = ["\(method) \(pathAndQuery) HTTP/1.1", "Host: \(authority)"]
        let names = Set(headers.keys.map { $0.lowercased() })
        for (name, value) in headers.sorted(by: { $0.key < $1.key }) { lines.append("\(name): \(value)") }
        if !names.contains("connection") { lines.append("Connection: close") }
        if let body, !names.contains("content-length") { lines.append("Content-Length: \(body.count)") }
        var out = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        if let body { out.append(body) }
        return out
    }

    static func readHead(_ reader: StreamReader) async throws -> Head {
        guard let raw = try await reader.until(headEnd, max: maxHead), let text = String(data: raw, encoding: .utf8) else { throw StreamHTTPError.malformed }
        let lines = text.components(separatedBy: "\r\n")
        let parts = lines[0].split(separator: " ", maxSplits: 2)
        guard parts.count >= 2, parts[0].hasPrefix("HTTP/1."), let status = Int(parts[1]) else { throw StreamHTTPError.malformed }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces)
            let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
            if let existing = headers[name] { headers[name] = "\(existing), \(value)" } else { headers[name] = value }
        }
        return Head(status: status, headers: headers)
    }

    static func readBody(_ reader: StreamReader, head: Head, method: String) async throws -> Data {
        if method == "HEAD" || head.status == 204 || head.status == 304 || (100 ..< 200).contains(head.status) { return Data() }
        if head.value("Transfer-Encoding")?.lowercased().contains("chunked") == true {
            var body = Data()
            while true {
                guard let sizeLine = try await reader.until(crlf, max: 1024), let text = String(data: sizeLine, encoding: .ascii),
                      let size = Int(text.split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? "", radix: 16), size >= 0
                else { throw StreamHTTPError.malformed }
                if size == 0 {
                    // Trailers, up to the empty line.
                    while let line = try await reader.until(crlf, max: maxHead), !line.isEmpty {}
                    return body
                }
                if body.count + size > maxBody { throw StreamHTTPError.tooLarge }
                body.append(try await reader.exactly(size))
                guard try await reader.exactly(2) == crlf else { throw StreamHTTPError.malformed }
            }
        }
        if let length = head.value("Content-Length").flatMap({ Int($0) }) {
            guard length >= 0, length <= maxBody else { throw StreamHTTPError.tooLarge }
            return try await reader.exactly(length)
        }
        return try await reader.toEnd(max: maxBody)
    }

    /// One request on `stream`, then the stream is closed.
    static func exchange(_ stream: ByteStream, url: URL, method: String, headers: [String: String], body: Data?) async throws -> (Data, HTTPURLResponse) {
        defer { stream.close() }
        guard let host = url.host else { throw StreamHTTPError.malformed }
        var pathAndQuery = url.path.isEmpty ? "/" : url.path
        if let q = url.query { pathAndQuery += "?\(q)" }
        let authority = url.port.map { "\(host):\($0)" } ?? host
        stream.send(requestBytes(method: method, pathAndQuery: pathAndQuery, authority: authority, headers: headers, body: body))
        let reader = StreamReader(stream)
        let head = try await readHead(reader)
        let data = try await readBody(reader, head: head, method: method)
        guard let response = HTTPURLResponse(url: url, statusCode: head.status, httpVersion: "HTTP/1.1", headerFields: head.headers) else { throw StreamHTTPError.malformed }
        return (data, response)
    }
}

/// A text WebSocket over a `ByteStream` that `open` connects (a Noise session). Made at once, like
/// `URLSessionWebSocketTask`; the connection and upgrade run in the background and a failure shows
/// on `receive` (a refused upgrade as `SocketError.refused`, with `Aftermath-Refusal`).
public final class StreamWebSocket: TextSocket, @unchecked Sendable {
    static let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    static let maxMessage = 16 * 1024 * 1024

    enum Op: UInt8 {
        case continuation = 0, text = 1, binary = 2, close = 8, ping = 9, pong = 10
    }

    let connecting: Task<StreamReader, Error>
    let lock = NSLock()
    var closedLocally = false
    var live: ByteStream?
    private var liveReader: StreamReader?

    public var lastBytes: ContinuousClock.Instant? { lock.withLock { liveReader }?.lastBytes }

    public init(url: URL, headers: [String: String], timeout: TimeInterval, open: @escaping @Sendable () async throws -> ByteStream) {
        connecting = Task {
            try await withTimeout(timeout) {
                let stream = try await open()
                do {
                    try Task.checkCancellation()
                    let reader = try await Self.upgrade(stream, url: url, headers: headers)
                    // Closed (or timed out) mid-dial: `withTimeout` has already answered with the
                    // cancel and drops this result, so the upgraded stream must be closed here.
                    try Task.checkCancellation()
                    return reader
                } catch {
                    stream.close()
                    throw error
                }
            }
        }
    }

    static func upgrade(_ stream: ByteStream, url: URL, headers: [String: String]) async throws -> StreamReader {
        let key = Random.bytes(16).base64EncodedString()
        var all = headers
        all["Upgrade"] = "websocket"
        all["Connection"] = "Upgrade"
        all["Sec-WebSocket-Key"] = key
        all["Sec-WebSocket-Version"] = "13"
        guard let host = url.host else { throw StreamHTTPError.malformed }
        var pathAndQuery = url.path.isEmpty ? "/" : url.path
        if let q = url.query { pathAndQuery += "?\(q)" }
        stream.send(StreamHTTP.requestBytes(method: "GET", pathAndQuery: pathAndQuery, authority: url.port.map { "\(host):\($0)" } ?? host, headers: all, body: nil))
        let reader = StreamReader(stream)
        let head = try await StreamHTTP.readHead(reader)
        guard head.status == 101 else { throw SocketError.refused(status: head.status, refusal: head.value(Wire.headerRefusal)) }
        let expected = Data(Insecure.SHA1.hash(data: Data((key + guid).utf8))).base64EncodedString()
        guard head.value("Sec-WebSocket-Accept") == expected else { throw StreamHTTPError.malformed }
        return reader
    }

    func ready() async throws -> StreamReader {
        let reader = try await connecting.value
        let closed = lock.withLock { () -> Bool in
            if closedLocally { return true }
            live = reader.stream
            liveReader = reader
            return false
        }
        if closed {
            reader.stream.close()
            throw SocketError.closed
        }
        return reader
    }

    /// A masked client frame (RFC 6455 §5.2), constructed in a single allocation with in-place masking.
    static func frame(_ op: Op, _ payload: Data) -> Data {
        let n = payload.count
        let headerLen = n < 126 ? 2 : (n <= 0xFFFF ? 4 : 10)
        let mask = Random.bytes(4)
        let m0 = mask[mask.startIndex]
        let m1 = mask[mask.startIndex + 1]
        let m2 = mask[mask.startIndex + 2]
        let m3 = mask[mask.startIndex + 3]
        var out = Data(count: headerLen + 4 + n)
        out.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) in
            dst[0] = 0x80 | op.rawValue
            if n < 126 {
                dst[1] = 0x80 | UInt8(n)
            } else if n <= 0xFFFF {
                dst[1] = 0x80 | 126
                dst[2] = UInt8(n >> 8)
                dst[3] = UInt8(n & 0xFF)
            } else {
                dst[1] = 0x80 | 127
                for idx in 0 ..< 8 {
                    dst[2 + idx] = UInt8((UInt64(n) >> UInt64(56 - idx * 8)) & 0xFF)
                }
            }
            dst[headerLen] = m0
            dst[headerLen + 1] = m1
            dst[headerLen + 2] = m2
            dst[headerLen + 3] = m3
            let bodyStart = headerLen + 4
            payload.withUnsafeBytes { (src: UnsafeRawBufferPointer) in
                let m = (m0, m1, m2, m3)
                var i = 0
                while i + 3 < n {
                    dst[bodyStart + i] = src[i] ^ m.0
                    dst[bodyStart + i + 1] = src[i + 1] ^ m.1
                    dst[bodyStart + i + 2] = src[i + 2] ^ m.2
                    dst[bodyStart + i + 3] = src[i + 3] ^ m.3
                    i += 4
                }
                while i < n {
                    let mb: UInt8 = switch i & 3 {
                    case 0: m.0
                    case 1: m.1
                    case 2: m.2
                    default: m.3
                    }
                    dst[bodyStart + i] = src[i] ^ mb
                    i += 1
                }
            }
        }
        return out
    }

    public func send(_ text: String) async throws {
        let reader = try await ready()
        reader.stream.send(Self.frame(.text, Data(text.utf8)))
    }

    public func receive() async throws -> String {
        let reader: StreamReader
        do { reader = try await ready() } catch let e as SocketError { throw e } catch { throw SocketError.closed }
        var message = Data()
        var messageOp: Op?
        while true {
            let (fin, op, payload) = try await Self.readFrame(reader)
            switch op {
            case .ping:
                reader.stream.send(Self.frame(.pong, payload))
            case .pong:
                break
            case .close:
                reader.stream.send(Self.frame(.close, payload.prefix(2)))
                reader.stream.close()
                throw SocketError.closed
            case .text, .binary:
                guard messageOp == nil else { throw failed(reader) }
                messageOp = op
                message = payload
            case .continuation:
                guard messageOp != nil else { throw failed(reader) }
                message.append(payload)
            }
            if message.count > Self.maxMessage { throw failed(reader) }
            if fin, messageOp != nil {
                // Like `URLSessionTextSocket`: a binary frame is read as UTF-8 text.
                return String(decoding: message, as: UTF8.self)
            }
        }
    }

    func failed(_ reader: StreamReader) -> Error {
        reader.stream.close()
        return SocketError.closed
    }

    static func readFrame(_ reader: StreamReader) async throws -> (Bool, Op, Data) {
        do {
            let h = try await reader.exactly(2)
            let b0 = h[h.startIndex], b1 = h[h.startIndex + 1]
            guard b0 & 0x70 == 0, let op = Op(rawValue: b0 & 0x0F), b1 & 0x80 == 0 else { throw SocketError.closed }
            var n = UInt64(b1 & 0x7F)
            if n == 126 {
                let e = try await reader.exactly(2)
                n = UInt64(e[e.startIndex]) << 8 | UInt64(e[e.startIndex + 1])
            } else if n == 127 {
                let e = try await reader.exactly(8)
                n = e.reduce(0) { $0 << 8 | UInt64($1) }
            }
            guard n <= UInt64(maxMessage) else { throw SocketError.closed }
            return (b0 & 0x80 != 0, op, try await reader.exactly(Int(n)))
        } catch {
            reader.stream.close()
            throw SocketError.closed
        }
    }

    public func close() {
        let stream = lock.withLock { () -> ByteStream? in
            closedLocally = true
            return live
        }
        connecting.cancel()
        if let stream {
            stream.send(Self.frame(.close, Data([0x03, 0xE8])))
            stream.close()
        } else {
            // Mid-dial: the dial may still finish (or already have) without seeing the cancel, and
            // nobody may call `ready()` again; the upgraded stream is closed once it resolves, so
            // the host never keeps the session open until its idle timeout.
            let connecting = connecting
            Task {
                guard let reader = try? await connecting.value else { return }
                reader.stream.close()
            }
        }
    }
}
