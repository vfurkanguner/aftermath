import CryptoKit
import Foundation

// Images in the transcript (iPhone spec §7.4): an attachment is granted a capability URL
// (`GrantMedia` → `/files?cap=…`), fetched with a fresh signature each time, and cached on disk
// by its cap.

public enum FileLoadError: Error, Equatable, Sendable {
    case status(Int)
    case tooLarge(Int)
    case badGrant
}

/// `MediaGrant`: `url` is `"/files?cap=<cap>"`, relative to the host.
public struct MediaGrant: Codable, Equatable, Sendable {
    public let url: String
    public let mime: String
    public let kind: String
    public let size: Int

    public init(url: String, mime: String, kind: String, size: Int) {
        self.url = url
        self.mime = mime
        self.kind = kind
        self.size = size
    }

    /// The capability in `url`, nil when it has none.
    public var cap: String? { Self.cap(of: url) }

    public static func cap(of url: String) -> String? {
        guard url.hasPrefix(Wire.filesPath + "?"),
              let items = URLComponents(string: url)?.queryItems,
              let cap = items.first(where: { $0.name == Wire.fileCapParam })?.value, !cap.isEmpty
        else { return nil }
        return cap
    }

    /// `GrantMedia`'s payload for a stored attachment.
    public static func attachmentPayload(_ attachmentId: String) -> JSONValue {
        .object(["source": .object(["kind": .string("attachment"), "attachmentId": .string(attachmentId)])])
    }
}

/// Files on disk keyed by cap (hashed: a cap is a secret and never a file name). Oldest files
/// beyond `limitBytes` are dropped after each store.
public final class FileCache: @unchecked Sendable {
    public let directory: URL
    let limitBytes: Int
    let lock = NSLock()

    public init(directory: URL, limitBytes: Int = 200 * 1024 * 1024) {
        self.directory = directory
        self.limitBytes = limitBytes
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    /// The app's cache: `Caches/files`, which iOS may purge.
    public static func app() -> FileCache {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return FileCache(directory: base.appendingPathComponent("files", isDirectory: true))
    }

    func url(for cap: String) -> URL {
        let digest = SHA256.hash(data: Data(cap.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(digest)
    }

    public func data(for cap: String) -> Data? {
        lock.withLock {
            let u = url(for: cap)
            guard let d = try? Data(contentsOf: u) else { return nil }
            // Touched, so trimming drops the least recently used first.
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: u.path)
            return d
        }
    }

    public func store(_ data: Data, for cap: String) {
        lock.withLock {
            try? data.write(to: url(for: cap), options: .atomic)
            trim()
        }
    }

    func trim() {
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
        var entries = files.compactMap { u -> (URL, Int, Date)? in
            guard let v = try? u.resourceValues(forKeys: Set(keys)) else { return nil }
            return (u, v.fileSize ?? 0, v.contentModificationDate ?? .distantPast)
        }
        var total = entries.reduce(0) { $0 + $1.1 }
        guard total > limitBytes else { return }
        entries.sort { $0.2 < $1.2 }
        for (u, size, _) in entries where total > limitBytes {
            try? FileManager.default.removeItem(at: u)
            total -= size
        }
    }
}

/// Loads an attachment's bytes: grant, then the disk cache by cap, then a signed fetch.
public struct MediaLoader: Sendable {
    public let cache: FileCache
    /// Larger files are not fetched on the phone.
    public let maxBytes: Int

    public init(cache: FileCache, maxBytes: Int = 25 * 1024 * 1024) {
        self.cache = cache
        self.maxBytes = maxBytes
    }

    public func attachment(_ attachmentId: String, on connection: HostConnection) async throws -> Data {
        let client = try await connection.connectedClient()
        let grant = try await client.call(RpcTag.grantMedia, MediaGrant.attachmentPayload(attachmentId), as: MediaGrant.self)
        return try await load(grant, on: connection)
    }

    public func load(_ grant: MediaGrant, on connection: HostConnection) async throws -> Data {
        guard let cap = grant.cap else { throw FileLoadError.badGrant }
        if let cached = cache.data(for: cap) { return cached }
        guard grant.size <= maxBytes else { throw FileLoadError.tooLarge(grant.size) }
        let data = try await connection.fetchFile(grant.url)
        cache.store(data, for: cap)
        return data
    }
}
