import Foundation

/// Any JSON value: tool inputs, RPC payloads, defects. Decoding never fails on shape, so one odd
/// value cannot fail the message around it.
public enum JSONValue: Codable, Equatable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else if let o = try? c.decode([String: JSONValue].self) { self = .object(o) }
        else { self = .null }
    }

    /// Fast, exception-free conversion from a `JSONSerialization` object graph into `JSONValue`.
    /// Distinguishes `CFBoolean` from numeric `NSNumber` so `true`/`false` never become `1`/`0`.
    public init(foundation value: Any) {
        switch value {
        case is NSNull:
            self = .null
        case let s as String:
            self = .string(s)
        case let n as NSNumber:
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                self = .bool(n.boolValue)
            } else {
                self = .number(n.doubleValue)
            }
        case let a as [Any]:
            var out: [JSONValue] = []
            out.reserveCapacity(a.count)
            for item in a { out.append(JSONValue(foundation: item)) }
            self = .array(out)
        case let d as [String: Any]:
            var out: [String: JSONValue] = [:]
            out.reserveCapacity(d.count)
            for (k, v) in d { out[k] = JSONValue(foundation: v) }
            self = .object(out)
        default:
            self = .null
        }
    }

    /// Parses UTF-8 JSON bytes into `JSONValue` using `JSONSerialization` (avoids Codable's
    /// multi-branch throw/catch cascade on every node).
    public static func decodeData(_ data: Data) -> JSONValue? {
        guard let obj = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed) else { return nil }
        return JSONValue(foundation: obj)
    }

    /// Converts this value into a `JSONSerialization`-compatible Foundation graph.
    func toFoundation() -> Any {
        switch self {
        case .null:
            return NSNull()
        case let .bool(b):
            return NSNumber(value: b)
        case let .number(n):
            if n.rounded() == n, abs(n) < 9.007_199_254_740_992e15 {
                return NSNumber(value: Int64(n))
            }
            return NSNumber(value: n)
        case let .string(s):
            return s
        case let .array(a):
            return a.map { $0.toFoundation() }
        case let .object(o):
            var out: [String: Any] = [:]
            out.reserveCapacity(o.count)
            for (k, v) in o { out[k] = v.toFoundation() }
            return out
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case let .bool(b): try c.encode(b)
        case let .number(n):
            // Whole numbers go out as integers (`afterSeq: 12`, not `12.0`), as the host's schemas expect.
            if n.rounded() == n, abs(n) < 9.007_199_254_740_992e15 { try c.encode(Int64(n)) } else { try c.encode(n) }
        case let .string(s): try c.encode(s)
        case let .array(a): try c.encode(a)
        case let .object(o): try c.encode(o)
        }
    }

    public subscript(key: String) -> JSONValue? {
        if case let .object(o) = self { return o[key] }
        return nil
    }

    public var stringValue: String? {
        if case let .string(s) = self { return s }
        return nil
    }

    public var numberValue: Double? {
        if case let .number(n) = self { return n }
        return nil
    }

    public var boolValue: Bool? {
        if case let .bool(b) = self { return b }
        return nil
    }

    /// Serializes this value to UTF-8 JSON bytes via `JSONSerialization` when valid, else `JSONEncoder`.
    func jsonData() throws -> Data {
        switch self {
        case .object, .array:
            let obj = toFoundation()
            if JSONSerialization.isValidJSONObject(obj) {
                return try JSONSerialization.data(withJSONObject: obj, options: [])
            }
            return try JSONEncoder().encode(self)
        default:
            return try JSONEncoder().encode(self)
        }
    }

    /// Decodes this value as `T` (through JSON bytes using a supplied `JSONDecoder`).
    public func decode<T: Decodable>(_ type: T.Type = T.self, using decoder: JSONDecoder = JSONDecoder()) throws -> T {
        try decoder.decode(T.self, from: jsonData())
    }

    /// Any `Encodable` as a JSON value.
    public static func from<T: Encodable>(_ value: T) throws -> JSONValue {
        let data = try JSONEncoder().encode(value)
        if let fast = decodeData(data) { return fast }
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }

    /// Compact JSON text (keys sorted, so it is stable).
    public var compactText: String {
        switch self {
        case .object, .array:
            let obj = toFoundation()
            if JSONSerialization.isValidJSONObject(obj),
               let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes]) {
                return String(decoding: data, as: UTF8.self)
            }
        default:
            break
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self) else { return "null" }
        return String(decoding: data, as: UTF8.self)
    }
}

/// Decodes an arbitrary JSON element and discards it, advancing an unkeyed container cursor in O(1)
/// without building a `JSONValue` tree or throwing.
struct JSONSkip: Decodable {
    init(from decoder: Decoder) throws {}
}

/// Decodes a JSON array in a single pass, silently dropping elements that fail to decode as `Item`
/// instead of failing the enclosing container or re-encoding through `[JSONValue]`.
struct LossyArray<Item: Decodable>: Decodable {
    let elements: [Item]

    init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        var out: [Item] = []
        if let count = c.count { out.reserveCapacity(count) }
        while !c.isAtEnd {
            if (try? c.decodeNil()) == true { continue }
            if let item = try? c.decode(Item.self) {
                out.append(item)
            } else if (try? c.decode(JSONSkip.self)) == nil {
                break
            }
        }
        elements = out
    }
}
