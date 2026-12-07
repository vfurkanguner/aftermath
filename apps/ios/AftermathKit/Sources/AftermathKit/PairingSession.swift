import Foundation

/// The phone's side of pairing over the network (spec §5.3): dial each route in the link until one
/// proves the pinned key on `/hello`, open `/pair` there, run `PhonePairing`'s steps up to the
/// code, then wait for the owner's answer. Usage: `reachCode()`, show `code`, then
/// `confirm()` (→ `PairedHost`) or `reject()`.
public actor PairingSession {
    public let link: PairLink
    let pairing: PhonePairing
    let transport: HostTransport
    var socket: TextSocket?
    var route: String?

    public init(link: PairLink, deviceKey: any DeviceKey, deviceName: String, appVersion: String, transport: HostTransport) {
        self.link = link
        pairing = PhonePairing(link: link, deviceKey: deviceKey, deviceName: deviceName, appVersion: appVersion)
        self.transport = transport
    }

    /// Steps 1–4: returns the 6-digit code both sides now show.
    public func reachCode() async throws -> String {
        var last: Error = HostError.unreachable("The link has no address")
        for candidate in link.routes {
            do {
                let hello = try await Hello.check(route: candidate, hostId: link.hostId, hostPub: link.hostPub, transport: transport)
                let check = ContractCheck(contract: hello.contract)
                if check != .ok { throw HostError.contract(check) }
                guard let url = URL(string: "ws://\(candidate)\(Wire.pairPath)") else { continue }
                let s = transport.webSocket(url, headers: [:], timeout: 8)
                socket = s
                route = candidate
                try await send(pairing.hello())
                try pairing.receiveHostHello(try await receive())
                try await send(pairing.reveal())
                guard let code = pairing.code else { throw PairingError.malformed }
                return code
            } catch let e as HostError {
                if case .contract = e { throw e }
                last = e
            } catch let e as PairingError {
                socket?.close()
                throw e
            } catch {
                socket?.close()
                socket = nil
                last = HostError.unreachable("Can't reach \(candidate)")
            }
        }
        throw last
    }

    /// "Codes match": waits for the owner's Approve on the host, then returns what to store.
    public func confirm() async throws -> (host: PairedHost, paired: PhonePairing.Paired) {
        try await send(PhonePairing.confirm)
        let end = try pairing.receiveEnd(try await receive())
        socket?.close()
        let routes = route.map { r in [r] + link.routes.filter { $0 != r } } ?? link.routes
        let host = PairedHost(hostId: link.hostId, hostPub: link.hostPub, hostName: link.hostName, deviceId: end.deviceId, routes: link.routes, lastGoodRoute: routes.first, owner: end.owner)
        return (host, end)
    }

    /// "Codes don't match": the host ends the request.
    public func reject() async {
        try? await send(PhonePairing.reject)
        socket?.close()
        socket = nil
    }

    public func cancel() {
        socket?.close()
        socket = nil
    }

    func send(_ m: [String: Any]) async throws {
        guard let socket else { throw PairingError.closed }
        let data = try JSONSerialization.data(withJSONObject: m, options: [.sortedKeys])
        try await socket.send(String(decoding: data, as: UTF8.self))
    }

    func receive() async throws -> [String: Any] {
        guard let socket else { throw PairingError.closed }
        let text: String
        do { text = try await socket.receive() } catch { throw PairingError.closed }
        guard let m = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else { throw PairingError.malformed }
        return m
    }
}
