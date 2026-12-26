import Darwin
import Foundation

/// The direct path through the NATs (AFT-551; the Mac's side is `packages/server/src/remote/direct/`,
/// same wire): after the relay room's `ready` offers signalling, the phone sends its candidates (its
/// interface addresses and what a public STUN server saw) as a `signal`, the Mac answers with its
/// own, and both punch UDP through their NATs. When a PROBE_ACK comes back within
/// `DirectPunch.timeout`, the phone leaves the relay and Noise IK runs over `DirectUDPStream` (shown
/// "Direct"); otherwise it stays on the relay. A symmetric NAT or a strict carrier keeps the relay.
///
/// Every direct datagram is `0xAF <type> <token: 8 bytes> …`: the token was agreed through the room,
/// so anything else is dropped. Noise above authenticates every byte anyway.
public struct DirectCandidate: Equatable, Hashable, Sendable {
    public let ip: String
    public let port: UInt16

    public init(ip: String, port: UInt16) {
        self.ip = ip
        self.port = port
    }

    var json: [String: Any] { ["ip": ip, "port": Int(port)] }

    static func list(_ value: Any?) -> [DirectCandidate]? {
        guard let items = value as? [Any] else { return nil }
        return items.prefix(8).compactMap { item in
            guard let m = item as? [String: Any], let ip = m["ip"] as? String, let port = m["port"] as? Int,
                  (1 ... 65535).contains(port), ip.split(separator: ".").count == 4, ip.split(separator: ".").allSatisfy({ UInt8($0) != nil })
            else { return nil }
            return DirectCandidate(ip: ip, port: UInt16(port))
        }
    }
}

enum DirectWire {
    static let magic: UInt8 = 0xAF
    static let tokenBytes = 8
    static let probe: UInt8 = 1, probeAck: UInt8 = 2, data: UInt8 = 3, ack: UInt8 = 4, fin: UInt8 = 5, ping: UInt8 = 6, rst: UInt8 = 7
    static let roleDevice: UInt8 = 0, roleHost: UInt8 = 1

    static func packet(_ type: UInt8, _ token: Data, _ body: Data = Data()) -> Data {
        var p = Data([magic, type])
        p.append(token)
        p.append(body)
        return p
    }

    static func segment(_ type: UInt8, _ token: Data, seq: UInt32, payload: Data) -> Data {
        var body = be32(seq)
        body.append(payload)
        return packet(type, token, body)
    }

    /// The type and body of a direct datagram carrying `token`; nil for anything else.
    static func read(_ d: Data, token: Data) -> (type: UInt8, body: Data)? {
        let b = [UInt8](d)
        guard b.count >= 2 + tokenBytes, b[0] == magic, Data(b[2 ..< 2 + tokenBytes]) == token else { return nil }
        return (b[1], Data(b[(2 + tokenBytes)...]))
    }

    static func be32(_ v: UInt32) -> Data { Data([UInt8(v >> 24), UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF)]) }
    static func readBE32(_ b: [UInt8], _ at: Int) -> UInt32 { UInt32(b[at]) << 24 | UInt32(b[at + 1]) << 16 | UInt32(b[at + 2]) << 8 | UInt32(b[at + 3]) }
}

/// The least of STUN (RFC 8489): a Binding request, and the mapped address in its answer.
public enum Stun {
    static let cookie: UInt32 = 0x2112_A442

    public static func isStun(_ d: Data) -> Bool {
        let b = [UInt8](d)
        return b.count >= 20 && b[0] & 0xC0 == 0 && DirectWire.readBE32(b, 4) == cookie
    }

    public static func bindingRequest() -> (packet: Data, txid: Data) {
        var txid = Data(count: 12)
        txid.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, 12, $0.baseAddress!) }
        var p = Data([0x00, 0x01, 0x00, 0x00])
        p.append(DirectWire.be32(cookie))
        p.append(txid)
        return (p, txid)
    }

    /// The mapped address in a Binding success for `txid` (XOR-MAPPED-ADDRESS, else MAPPED-ADDRESS); nil otherwise.
    public static func parseBindingResponse(_ d: Data, txid: Data) -> DirectCandidate? {
        guard isStun(d) else { return nil }
        let b = [UInt8](d)
        guard b[0] == 0x01, b[1] == 0x01, Data(b[8 ..< 20]) == txid else { return nil }
        let end = min(b.count, 20 + (Int(b[2]) << 8 | Int(b[3])))
        var at = 20
        var plain: DirectCandidate?
        while at + 4 <= end {
            let type = Int(b[at]) << 8 | Int(b[at + 1])
            let length = Int(b[at + 2]) << 8 | Int(b[at + 3])
            let v = at + 4
            guard v + length <= end else { break }
            if type == 0x0020 || type == 0x0001, length >= 8, b[v + 1] == 0x01 {
                var port = UInt16(b[v + 2]) << 8 | UInt16(b[v + 3])
                var addr = DirectWire.readBE32(b, v + 4)
                if type == 0x0020 {
                    port ^= UInt16(cookie >> 16)
                    addr ^= cookie
                }
                let c = DirectCandidate(ip: "\(addr >> 24).\((addr >> 16) & 0xFF).\((addr >> 8) & 0xFF).\(addr & 0xFF)", port: port)
                if type == 0x0020 { return c }
                plain = c
            }
            at = v + length + (4 - length % 4) % 4
        }
        return plain
    }

    /// A STUN server's answer to `request`, saying it came from `from` (tests).
    public static func bindingResponse(_ request: Data, from: DirectCandidate) -> Data? {
        let r = [UInt8](request)
        guard isStun(request), r[0] == 0x00, r[1] == 0x01 else { return nil }
        var p = Data([0x01, 0x01, 0x00, 0x0C])
        p.append(DirectWire.be32(cookie))
        p.append(Data(r[8 ..< 20]))
        p.append(Data([0x00, 0x20, 0x00, 0x08, 0x00, 0x01]))
        let port = from.port ^ UInt16(cookie >> 16)
        p.append(Data([UInt8(port >> 8), UInt8(port & 0xFF)]))
        let parts = from.ip.split(separator: ".").compactMap { UInt32($0) }
        let addr = parts.count == 4 ? parts[0] << 24 | parts[1] << 16 | parts[2] << 8 | parts[3] : 0
        p.append(DirectWire.be32(addr ^ cookie))
        return p
    }
}

/// One IPv4 UDP socket on an ephemeral port. Everything it hears arrives on `queue`.
public final class UDPSocket: @unchecked Sendable {
    let queue: DispatchQueue
    private let fd: Int32
    private let source: DispatchSourceRead
    private var closed = false
    /// Set on `queue`.
    var onMessage: ((Data, DirectCandidate) -> Void)?

    public init(queue: DispatchQueue = DispatchQueue(label: "aftermath.direct")) throws {
        self.queue = queue
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { throw StreamError.closed }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_port = 0
        addr.sin_addr.s_addr = INADDR_ANY
        let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        guard bound == 0 else {
            Darwin.close(fd)
            throw StreamError.closed
        }
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        self.fd = fd
        source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.drain() }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
    }

    public var port: UInt16 {
        var addr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) } }
        return UInt16(bigEndian: addr.sin_port)
    }

    private func drain() {
        var buffer = [UInt8](repeating: 0, count: 2048)
        while true {
            var from = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let n = withUnsafeMutablePointer(to: &from) { p in
                p.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(fd, &buffer, buffer.count, 0, $0, &len) }
            }
            guard n > 0 else { return }
            var ip = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            var a = from.sin_addr
            inet_ntop(AF_INET, &a, &ip, socklen_t(INET_ADDRSTRLEN))
            onMessage?(Data(buffer[0 ..< n]), DirectCandidate(ip: String(cString: ip), port: UInt16(bigEndian: from.sin_port)))
        }
    }

    /// Sends to an IPv4 literal (anything else is dropped).
    func send(_ data: Data, to c: DirectCandidate) {
        guard !closed else { return }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_port = c.port.bigEndian
        guard inet_pton(AF_INET, c.ip, &addr.sin_addr) == 1 else { return }
        _ = data.withUnsafeBytes { bytes in
            withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sendto(fd, bytes.baseAddress, data.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        }
    }

    public func close() {
        queue.async { [self] in
            guard !closed else { return }
            closed = true
            source.cancel()
        }
    }

    /// The IPv4 addresses of `host` (a literal, or a name: blocking lookup).
    static func resolve(_ host: String) -> [String] {
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_DGRAM
        var result: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, nil, &hints, &result) == 0, let first = result else { return [] }
        defer { freeaddrinfo(first) }
        var out: [String] = []
        var at: UnsafeMutablePointer<addrinfo>? = first
        while let info = at {
            if let sa = info.pointee.ai_addr, sa.pointee.sa_family == sa_family_t(AF_INET) {
                var ip = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var a = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                inet_ntop(AF_INET, &a, &ip, socklen_t(INET_ADDRSTRLEN))
                out.append(String(cString: ip))
            }
            at = info.pointee.ai_next
        }
        return out
    }

    /// This device's IPv4 interface addresses (up, not loopback).
    public static func localAddresses() -> [String] {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return [] }
        defer { freeifaddrs(first) }
        var out: [String] = []
        var at: UnsafeMutablePointer<ifaddrs>? = first
        while let i = at {
            let flags = Int32(i.pointee.ifa_flags)
            if let sa = i.pointee.ifa_addr, sa.pointee.sa_family == sa_family_t(AF_INET), flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0 {
                var ip = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var a = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                inet_ntop(AF_INET, &a, &ip, socklen_t(INET_ADDRSTRLEN))
                out.append(String(cString: ip))
            }
            at = i.pointee.ifa_next
        }
        return Array(Set(out)).sorted()
    }
}

/// A reliable, ordered byte stream over one UDP path, as a `ByteStream` (the Mac's `udp-stream.ts`):
/// numbered DATA/FIN segments, cumulative ACKs with a selective-ack bitmap, a retransmit timeout
/// (Karn's rule), PINGs that keep the NAT open, and RST when one end goes away. Runs on its socket's queue.
public final class DirectUDPStream: ByteStream, @unchecked Sendable {
    static let segmentBytes = 1180
    static let window = 128
    static let sackBytes = window / 8
    static let rtoInitial = 0.4, rtoMin = 0.15, rtoMax = 4.0
    static let keepalive = 10.0, dead = 30.0

    private struct Segment {
        let seq: UInt32
        let packet: Data
        var sentAt: Double
        var retransmitted = false
        var sacked = false
    }

    private let queue: DispatchQueue
    private let token: Data
    private let transmitRaw: (Data) -> Void
    private let onClose: () -> Void
    private var waiting: [(UInt8, Data)] = []
    private var inFlight: [Segment] = []
    private var nextSeq: UInt32 = 0
    private var lastAck: UInt32 = 0
    private var rto = DirectUDPStream.rtoInitial
    private var srtt: Double?
    private var rttvar = 0.0
    private var timerGeneration = 0
    private var timerArmed = false
    private var expected: UInt32 = 0
    private var early: [UInt32: (UInt8, Data)] = [:]
    private var chunks: [Data] = []
    private var readers: [CheckedContinuation<Data, Never>] = []
    private var ended = false
    private var closed = false
    private var lastSent = 0.0
    private var lastHeard = 0.0
    private var keepaliveTimer: DispatchSourceTimer?

    private static func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

    /// `transmit` sends one datagram to the chosen address; call `receive(datagram:)` on `queue`.
    init(queue: DispatchQueue, token: Data, transmit: @escaping (Data) -> Void, onClose: @escaping () -> Void) {
        self.queue = queue
        self.token = token
        transmitRaw = transmit
        self.onClose = onClose
        lastSent = Self.now()
        lastHeard = Self.now()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + Self.keepalive / 2, repeating: Self.keepalive / 2)
        t.setEventHandler { [weak self] in self?.tickKeepalive() }
        t.resume()
        keepaliveTimer = t
    }

    // MARK: ByteStream

    public func send(_ data: Data) {
        queue.async { [self] in
            guard !closed, !data.isEmpty else { return }
            var at = data.startIndex
            while at < data.endIndex {
                let end = data.index(at, offsetBy: Self.segmentBytes, limitedBy: data.endIndex) ?? data.endIndex
                waiting.append((DirectWire.data, Data(data[at ..< end])))
                at = end
            }
            pump()
        }
    }

    public func receive() async throws -> Data {
        await withCheckedContinuation { (c: CheckedContinuation<Data, Never>) in
            queue.async { [self] in
                if !chunks.isEmpty { c.resume(returning: chunks.removeFirst()) } else if ended { c.resume(returning: Data()) } else { readers.append(c) }
            }
        }
    }

    public func close() {
        queue.async { [self] in
            guard !closed else { return }
            transmitRaw(DirectWire.packet(DirectWire.rst, token))
            finish()
        }
    }

    // MARK: on `queue`

    private func transmit(_ p: Data) {
        guard !closed else { return }
        lastSent = Self.now()
        transmitRaw(p)
    }

    private func finish() {
        guard !closed else { return }
        closed = true
        endReading()
        keepaliveTimer?.cancel()
        keepaliveTimer = nil
        timerGeneration += 1
        onClose()
    }

    private func endReading() {
        ended = true
        for r in readers { r.resume(returning: Data()) }
        readers = []
    }

    private func deliver(_ type: UInt8, _ payload: Data) {
        if type == DirectWire.fin {
            endReading()
            return
        }
        guard !payload.isEmpty else { return }
        if let r = readers.first {
            readers.removeFirst()
            r.resume(returning: payload)
        } else {
            chunks.append(payload)
        }
    }

    private func arm() {
        timerGeneration += 1
        timerArmed = false
        guard !closed, !inFlight.isEmpty else { return }
        timerArmed = true
        let generation = timerGeneration
        queue.asyncAfter(deadline: .now() + rto) { [weak self] in
            guard let self, generation == self.timerGeneration else { return }
            self.onTimeout()
        }
    }

    private func onTimeout() {
        timerArmed = false
        guard !closed, let i = inFlight.firstIndex(where: { !$0.sacked }) else { return }
        rto = min(rto * 2, Self.rtoMax)
        resend(i)
        arm()
    }

    private func resend(_ i: Int) {
        inFlight[i].retransmitted = true
        inFlight[i].sentAt = Self.now()
        transmit(inFlight[i].packet)
    }

    private func pump() {
        while !closed, inFlight.count < Self.window, !waiting.isEmpty {
            let (type, payload) = waiting.removeFirst()
            let seq = nextSeq
            nextSeq &+= 1
            let p = DirectWire.segment(type, token, seq: seq, payload: payload)
            inFlight.append(Segment(seq: seq, packet: p, sentAt: Self.now()))
            transmit(p)
        }
        if !timerArmed { arm() }
    }

    private func onAck(_ next: UInt32, sack: [UInt8]) {
        var sample: Double?
        if next > lastAck {
            lastAck = next
            while let first = inFlight.first, first.seq < next {
                if !first.retransmitted { sample = Self.now() - first.sentAt }
                inFlight.removeFirst()
            }
            timerGeneration += 1
            timerArmed = false
        }
        var highest: Int64 = -1
        for i in inFlight.indices {
            let bit = Int64(inFlight[i].seq) - Int64(next) - 1
            guard bit >= 0, bit < Int64(sack.count * 8) else { continue }
            if (sack[Int(bit >> 3)] >> UInt8(bit & 7)) & 1 == 1 {
                if !inFlight[i].sacked, !inFlight[i].retransmitted { sample = Self.now() - inFlight[i].sentAt }
                inFlight[i].sacked = true
                highest = max(highest, Int64(inFlight[i].seq))
            }
        }
        if let s = sample {
            if let r = srtt {
                rttvar = 0.75 * rttvar + 0.25 * abs(r - s)
                srtt = 0.875 * r + 0.125 * s
            } else {
                srtt = s
                rttvar = s / 2
            }
            rto = min(Self.rtoMax, max(Self.rtoMin, (srtt ?? s) + 4 * rttvar))
        }
        let roundTrip = srtt ?? Self.rtoMin
        for i in inFlight.indices {
            if Int64(inFlight[i].seq) >= highest { break }
            if !inFlight[i].sacked, Self.now() - inFlight[i].sentAt > roundTrip { resend(i) }
        }
        pump()
        if !timerArmed { arm() }
    }

    private func sendAck() {
        var body = DirectWire.be32(expected)
        var bits = [UInt8](repeating: 0, count: Self.sackBytes)
        for seq in early.keys {
            let bit = Int64(seq) - Int64(expected) - 1
            if bit >= 0, bit < Int64(Self.sackBytes * 8) { bits[Int(bit >> 3)] |= 1 << UInt8(bit & 7) }
        }
        body.append(Data(bits))
        transmit(DirectWire.packet(DirectWire.ack, token, body))
    }

    private func onSegment(_ type: UInt8, seq: UInt32, payload: Data) {
        if seq == expected {
            expected &+= 1
            deliver(type, payload)
            while let n = early.removeValue(forKey: expected) {
                expected &+= 1
                deliver(n.0, n.1)
            }
        } else if seq > expected, seq < expected &+ UInt32(Self.window * 2), early[seq] == nil {
            early[seq] = (type, payload)
        }
        sendAck()
    }

    private func tickKeepalive() {
        guard !closed else { return }
        if Self.now() - lastHeard > Self.dead {
            finish()
            return
        }
        if Self.now() - lastSent >= Self.keepalive / 2 { transmit(DirectWire.packet(DirectWire.ping, token)) }
    }

    /// A datagram from the chosen address (on `queue`).
    func receive(datagram: Data) {
        guard !closed, let p = DirectWire.read(datagram, token: token) else { return }
        lastHeard = Self.now()
        let b = [UInt8](p.body)
        switch p.type {
        case DirectWire.data, DirectWire.fin:
            if ended { sendAck() } else if b.count >= 4 { onSegment(p.type, seq: DirectWire.readBE32(b, 0), payload: Data(b[4...])) }
        case DirectWire.ack:
            if b.count >= 4 { onAck(DirectWire.readBE32(b, 0), sack: Array(b[4...])) }
        case DirectWire.ping:
            sendAck()
        case DirectWire.rst:
            finish()
        default:
            break
        }
    }
}

/// One side of a punch: a fresh socket, its candidates, and the session token.
public final class DirectPunch: @unchecked Sendable {
    public static let interval = 0.1
    /// How long the phone waits for a direct path after the room's `ready` before it keeps the relay.
    public static let timeout = 2.5
    public static let gatherTimeout = 0.7
    public static let signalVersion = 1
    public static let defaultStunServers: [(host: String, port: UInt16)] = [("stun.cloudflare.com", 3478), ("stun.l.google.com", 19302)]

    let socket: UDPSocket
    public let token: Data
    public private(set) var candidates: [DirectCandidate] = []

    init(socket: UDPSocket, token: Data) {
        self.socket = socket
        self.token = token
    }

    /// Opens a socket and gathers: interface addresses at its port, then what STUN saw.
    public static func open(token: Data? = nil, stunServers: [(host: String, port: UInt16)] = defaultStunServers, localAddresses: [String] = UDPSocket.localAddresses()) async throws -> DirectPunch {
        let socket = try UDPSocket()
        let t: Data = token ?? {
            var d = Data(count: DirectWire.tokenBytes)
            d.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, DirectWire.tokenBytes, $0.baseAddress!) }
            return d
        }()
        let punch = DirectPunch(socket: socket, token: t)
        let port = socket.port
        var found = localAddresses.map { DirectCandidate(ip: $0, port: port) }
        if let seen = await punch.stun(stunServers), !found.contains(seen) { found.append(seen) }
        punch.candidates = Array(found.prefix(8))
        return punch
    }

    private func stun(_ servers: [(host: String, port: UInt16)]) async -> DirectCandidate? {
        guard !servers.isEmpty else { return nil }
        let deadline = Date().addingTimeInterval(Self.gatherTimeout)
        // AFT-575: bound blocking getaddrinfo DNS lookups by the gather deadline so a stalled
        // resolver never hangs DirectPunch.open past DirectPunch.timeout.
        let targets: [DirectCandidate] = await withCheckedContinuation { (c: CheckedContinuation<[DirectCandidate], Never>) in
            let lock = NSLock()
            var resumed = false
            let finish: ([DirectCandidate]) -> Void = { list in
                lock.lock()
                guard !resumed else { return lock.unlock() }
                resumed = true
                lock.unlock()
                c.resume(returning: list)
            }
            DispatchQueue.global(qos: .userInitiated).async {
                let resolved = servers.compactMap { s in UDPSocket.resolve(s.host).first.map { DirectCandidate(ip: $0, port: s.port) } }
                finish(resolved)
            }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + Self.gatherTimeout) {
                finish([])
            }
        }
        let remaining = deadline.timeIntervalSinceNow
        guard !targets.isEmpty, remaining > 0.05 else { return nil }
        let asks = targets.map { _ in Stun.bindingRequest() }
        return await withCheckedContinuation { (c: CheckedContinuation<DirectCandidate?, Never>) in
            let q = socket.queue
            q.async { [self] in
                var done = false
                let finish: (DirectCandidate?) -> Void = { v in
                    guard !done else { return }
                    done = true
                    self.socket.onMessage = nil
                    c.resume(returning: v)
                }
                socket.onMessage = { data, _ in
                    guard Stun.isStun(data) else { return }
                    for ask in asks { if let m = Stun.parseBindingResponse(data, txid: ask.txid) { return finish(m) } }
                }
                let send = { for (i, t) in targets.enumerated() { self.socket.send(asks[i].packet, to: t) } }
                send()
                q.asyncAfter(deadline: .now() + remaining / 3) { if !done { send() } }
                q.asyncAfter(deadline: .now() + 2 * remaining / 3) { if !done { send() } }
                q.asyncAfter(deadline: .now() + remaining) { finish(nil) }
            }
        }
    }

    /// The phone's `signal`: `{ v, token, candidates }`.
    public var deviceSignal: [String: Any] {
        ["v": Self.signalVersion, "token": token.base64URLEncodedString(), "candidates": candidates.map(\.json)]
    }

    /// The Mac's `signal` answer's candidates; nil for anything else.
    public static func hostCandidates(_ d: Any?) -> [DirectCandidate]? {
        guard let m = d as? [String: Any], m["v"] as? Int == signalVersion else { return nil }
        return DirectCandidate.list(m["candidates"])
    }

    /// Punches toward `peer` as the phone (`asHost` false: takes the first PROBE_ACK's address) or as
    /// the Mac (tests: takes the address the first stream datagram comes from), for at most `within`.
    public func connect(toward peer: [DirectCandidate], asHost: Bool = false, within: TimeInterval) async -> DirectUDPStream? {
        guard !peer.isEmpty else {
            socket.close()
            return nil
        }
        let mine = asHost ? DirectWire.roleHost : DirectWire.roleDevice
        let theirs = asHost ? DirectWire.roleDevice : DirectWire.roleHost
        return await withCheckedContinuation { (c: CheckedContinuation<DirectUDPStream?, Never>) in
            let q = socket.queue
            q.async { [self] in
                var done = false
                let probe = DirectWire.packet(DirectWire.probe, token, Data([mine]))
                let tick = { for p in peer { self.socket.send(probe, to: p) } }
                let timer = DispatchSource.makeTimerSource(queue: q)
                timer.schedule(deadline: .now() + Self.interval, repeating: Self.interval)
                timer.setEventHandler { tick() }
                timer.resume()
                let finish: (DirectUDPStream?) -> Void = { s in
                    guard !done else { return }
                    done = true
                    timer.cancel()
                    if s == nil {
                        self.socket.onMessage = nil
                        self.socket.close()
                    }
                    c.resume(returning: s)
                }
                let lock = { (from: DirectCandidate, first: Data?) -> DirectUDPStream in
                    let socket = self.socket
                    let stream = DirectUDPStream(queue: q, token: self.token, transmit: { socket.send($0, to: from) }, onClose: { socket.close() })
                    socket.onMessage = { d, f in if f == from { stream.receive(datagram: d) } }
                    if let first { stream.receive(datagram: first) }
                    return stream
                }
                socket.onMessage = { data, from in
                    guard let p = DirectWire.read(data, token: self.token) else { return }
                    switch p.type {
                    case DirectWire.probe:
                        if p.body.first == theirs { self.socket.send(DirectWire.packet(DirectWire.probeAck, self.token, Data([mine])), to: from) }
                    case DirectWire.probeAck where !asHost:
                        guard p.body.first == theirs else { return }
                        let stream = lock(from, nil)
                        // Tells the Mac which address won before the first Noise bytes do.
                        self.socket.send(DirectWire.packet(DirectWire.ping, self.token), to: from)
                        finish(stream)
                    case DirectWire.data, DirectWire.ping:
                        if asHost { finish(lock(from, data)) }
                    default:
                        break
                    }
                }
                tick()
                q.asyncAfter(deadline: .now() + max(0, within)) { finish(nil) }
            }
        }
    }

    public func cancel() { socket.close() }
}

/// What the relay dials learned (AFT-551): whether a host's last relay dial went direct, and when a
/// punch to it last failed (then it is not punched again for `retryAfter`: a symmetric NAT stays one).
public final class RelayPaths: @unchecked Sendable {
    public static let retryAfter: TimeInterval = 10 * 60
    private let lock = NSLock()
    private var direct: [String: Bool] = [:]
    private var failed: [String: Date] = [:]
    private var held: Set<String> = []

    public init() {}

    public func wentDirect(_ hostId: String) -> Bool { lock.withLock { direct[hostId] ?? false } }
    func record(_ hostId: String, direct d: Bool) { lock.withLock { direct[hostId] = d } }

    func shouldPunch(_ hostId: String, now: Date = Date()) -> Bool {
        lock.withLock { !held.contains(hostId) && failed[hostId].map { now.timeIntervalSince($0) >= Self.retryAfter } ?? true }
    }

    /// Another network: what failed there may work here.
    func forget(_ hostId: String) {
        lock.withLock { _ = failed.removeValue(forKey: hostId) }
    }

    /// While held, a relay dial does not stop to punch: the owner waits for it.
    func hold(_ hostId: String, _ on: Bool) {
        lock.withLock { if on { held.insert(hostId) } else { held.remove(hostId) } }
    }

    func punched(_ hostId: String, ok: Bool, now: Date = Date()) {
        lock.withLock { failed[hostId] = ok ? nil : now }
    }
}

extension Data {
    func base64URLEncodedString() -> String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
