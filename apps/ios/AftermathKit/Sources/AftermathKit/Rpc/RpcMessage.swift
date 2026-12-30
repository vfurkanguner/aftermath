import Foundation

/// Effect RPC's JSON wire messages (`effect/src/rpc/RpcMessage.ts`, `RpcSerialization.layerJson`):
/// one JSON object per WebSocket frame. The server may also be sent an array; it never sends one,
/// but the decoder accepts both.
public enum RpcClientMessage: Equatable, Sendable {
    case request(id: String, tag: String, payload: JSONValue)
    /// One per received `Chunk`: the server waits for it before writing the stream's next chunk.
    case ack(requestId: String)
    case interrupt(requestId: String)
    case ping
    case eof

    public var json: JSONValue {
        switch self {
        case let .request(id, tag, payload):
            return .object(["_tag": .string("Request"), "id": .string(id), "tag": .string(tag), "payload": payload, "headers": .array(RpcTag.ambient.contains(tag) ? [.array([.string("aftermath-background"), .string("1")])] : [])])
        case let .ack(id): return .object(["_tag": .string("Ack"), "requestId": .string(id)])
        case let .interrupt(id): return .object(["_tag": .string("Interrupt"), "requestId": .string(id)])
        case .ping: return .object(["_tag": .string("Ping")])
        case .eof: return .object(["_tag": .string("Eof")])
        }
    }

    public var text: String { json.compactText }
}

/// Why an RPC failed, from its `Exit`'s cause.
public enum RpcFailure: Error, Equatable, Sendable {
    /// A typed error (`NotFound`, `DbError`, …): its `_tag` and the whole value.
    case fail(tag: String, error: JSONValue)
    /// The handler died (a defect).
    case die(JSONValue)
    /// The server interrupted the call.
    case interrupted
    /// The connection went away before the call ended.
    case disconnected
    /// The server reported a protocol defect for the whole connection.
    case defect(JSONValue)
    /// The answer did not decode as the expected shape.
    case badResponse(String)

    /// The text the app shows: known tags read as words, unknown ones as "The Mac refused: <tag>" (spec §3).
    public var message: String {
        switch self {
        case let .fail(tag, error):
            switch tag {
            case "NotFound": return "Not found on the Mac."
            case "AccessRemoved": return "Your access to this project was removed."
            case "DbError": return "The Mac couldn't read its database."
            case "ThreadBusy": return "A turn is already running."
            case "ApprovalNotPending": return "That request was already answered."
            case "ApprovalOwnerOnly": return "Only the Mac's owner can answer this."
            case "OwnerOnlySetting": return "Only the Mac's owner can do that."
            case "MediaUnavailable": return "The file isn't available."
            case "PushNotADevice": return "The Mac doesn't know this iPhone as a paired device."
            default:
                if let m = error["message"]?.stringValue, !m.isEmpty { return m }
                return "The Mac refused: \(tag)"
            }
        case .die: return "The Mac hit an error."
        case .interrupted: return "Stopped by the Mac."
        case .disconnected: return "Disconnected."
        case .defect: return "The Mac couldn't understand this app."
        case let .badResponse(why): return "Unexpected answer from the Mac (\(why))."
        }
    }
}

public enum RpcExit: Equatable, Sendable {
    case success(JSONValue?)
    case failure(RpcFailure)
}

public enum RpcServerMessage: Equatable, Sendable {
    case chunk(requestId: String, values: [JSONValue])
    case exit(requestId: String, exit: RpcExit)
    case defect(JSONValue)
    case pong
    /// A message of a kind this build doesn't know: ignored.
    case unknown(String)

    /// Decodes one frame's text into its messages. A malformed frame yields nothing (never a crash).
    public static func decode(_ text: String) -> [RpcServerMessage] {
        guard let data = text.data(using: .utf8), let value = JSONValue.decodeData(data) else { return [] }
        if case let .array(items) = value { return items.compactMap(message) }
        return message(value).map { [$0] } ?? []
    }

    static func requestId(_ v: JSONValue?) -> String? {
        switch v {
        case let .string(s)?: return s
        case let .number(n)?: return String(Int64(n))
        default: return nil
        }
    }

    static func message(_ v: JSONValue) -> RpcServerMessage? {
        guard let tag = v["_tag"]?.stringValue else { return nil }
        switch tag {
        case "Chunk":
            guard let id = requestId(v["requestId"]) else { return nil }
            if case let .array(values)? = v["values"] { return .chunk(requestId: id, values: values) }
            return .chunk(requestId: id, values: [])
        case "Exit":
            guard let id = requestId(v["requestId"]), let exit = v["exit"] else { return nil }
            return .exit(requestId: id, exit: decodeExit(exit))
        case "Defect": return .defect(v["defect"] ?? .null)
        case "Pong": return .pong
        default: return .unknown(tag)
        }
    }

    /// `{_tag:"Success",value}` or `{_tag:"Failure",cause:[{_tag:"Fail",error}|{_tag:"Die",defect}|{_tag:"Interrupt"}]}`.
    /// The first `Fail` wins over a `Die`, which wins over an `Interrupt`.
    static func decodeExit(_ v: JSONValue) -> RpcExit {
        if v["_tag"]?.stringValue == "Success" { return .success(v["value"]) }
        var reasons: [JSONValue] = []
        switch v["cause"] {
        case let .array(items)?: reasons = items
        case let .object(o)?: reasons = [.object(o)]
        default: break
        }
        if let fail = reasons.first(where: { $0["_tag"]?.stringValue == "Fail" }) {
            let error = fail["error"] ?? .null
            return .failure(.fail(tag: error["_tag"]?.stringValue ?? "Unknown", error: error))
        }
        if let die = reasons.first(where: { $0["_tag"]?.stringValue == "Die" }) {
            return .failure(.die(die["defect"] ?? .null))
        }
        return .failure(.interrupted)
    }
}
