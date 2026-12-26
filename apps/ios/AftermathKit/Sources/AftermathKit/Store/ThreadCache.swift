import CryptoKit
import Foundation

/// The threads this iPhone has read, kept on it: each Mac's thread list and each opened thread as
/// folded, so the app opens on what was there and asks the Mac only for what came after.
///
/// One compressed file per thread: a thread is always read and written whole, so a database would
/// add nothing. Everything here can be fetched again, so a file that can't be read is just dropped.
/// The files are encrypted while the iPhone is locked and never go into a backup.
public actor ThreadCache {
    public struct Limits: Sendable {
        var bytes = 80 * 1024 * 1024
        var threads = 200
        var perThread = 12 * 1024 * 1024
        public init() {}
        init(bytes: Int, threads: Int, perThread: Int) {
            self.bytes = bytes
            self.threads = threads
            self.perThread = perThread
        }
    }

    public struct SavedThread: Sendable {
        public let view: ThreadView
        public let savedAt: Date
    }

    /// Bumped when `ThreadView` changes shape; `build` covers events a newer app reads.
    static let format = 2

    struct Envelope<T: Codable>: Codable {
        let key: String
        let savedAt: Date
        let value: T
    }

    let root: URL
    let build: String
    let limits: Limits
    let delay: Duration
    private var pending: [URL: @Sendable () -> Data?] = [:]
    private var writer: Task<Void, Never>?
    /// Macs removed while the app runs: a late write must not bring their threads back.
    private var removed: Set<String> = []

    /// `build`: the app's version; another version reads the threads from the Mac again.
    public init(root: URL, build: String, limits: Limits = Limits(), delay: Duration = .seconds(3)) {
        self.root = root
        self.build = build
        self.limits = limits
        self.delay = delay
    }

    /// `Application Support/Threads`.
    public static func standard(build: String) -> ThreadCache {
        ThreadCache(root: URL.applicationSupportDirectory.appending(path: "Threads", directoryHint: .isDirectory), build: build)
    }

    // MARK: reading

    public func workspace(host: String) -> Workspace? { savedWorkspace(host: host)?.workspace }

    /// The thread list, and when the Mac sent it.
    public func savedWorkspace(host: String) -> (workspace: Workspace, savedAt: Date)? {
        read(Workspace.self, at: workspaceFile(host), key: "workspace").map { ($0.value, $0.savedAt) }
    }

    public func thread(_ id: String, host: String) -> SavedThread? {
        let file = threadFile(id, host)
        guard let saved = read(ThreadView.self, at: file, key: id) else { return nil }
        // Read just now: the last to go when room is needed.
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
        return SavedThread(view: saved.value, savedAt: saved.savedAt)
    }

    // MARK: writing (gathered: a running turn changes its thread many times a second)

    public func save(_ workspace: Workspace, host: String) {
        put(workspace, key: "workspace", at: workspaceFile(host), host: host)
    }

    public func save(_ view: ThreadView, thread id: String, host: String) {
        put(view, key: id, at: threadFile(id, host), host: host)
    }

    /// Writes what is waiting now (the app leaves the screen).
    public func flush() {
        writer?.cancel()
        writer = nil
        let work = pending
        pending = [:]
        for (file, encode) in work {
            guard let data = encode() else { continue }
            if data.count > limits.perThread {
                try? FileManager.default.removeItem(at: file)
                continue
            }
            write(data, to: file)
        }
        if !work.isEmpty { trim() }
    }

    // MARK: removing

    public func remove(thread id: String, host: String) {
        drop(threadFile(id, host))
    }

    /// Everything of a Mac that is no longer paired.
    public func remove(host: String) {
        removed.insert(host)
        let folder = folder(host)
        pending = pending.filter { $0.key != workspaceFile(host) && $0.key.deletingLastPathComponent().path != threadFolder(host).path }
        try? FileManager.default.removeItem(at: folder)
    }

    /// Paired (again): its threads are kept from here on.
    public func allow(host: String) { removed.remove(host) }

    /// Macs removed while this could not run (another build, a crash).
    public func keepOnly(hosts: [String]) {
        let known = Set(hosts.map { folder($0).lastPathComponent })
        for url in contents(root) where !known.contains(url.lastPathComponent) { try? FileManager.default.removeItem(at: url) }
    }

    /// The Mac's own list just came: threads deleted there, or no longer shared with this person, go
    /// from here too.
    public func keepOnly(threadsOf workspace: Workspace, host: String) {
        let known = Set(workspace.projects.flatMap { $0.threads.map { threadFile($0.id, host).lastPathComponent } })
        let stale = contents(threadFolder(host)) + pending.keys.filter { $0.deletingLastPathComponent().path == threadFolder(host).path }
        for url in stale where !known.contains(url.lastPathComponent) { drop(url) }
    }

    // MARK: files

    private func folder(_ host: String) -> URL { root.appending(path: Self.name(host), directoryHint: .isDirectory) }
    private func threadFolder(_ host: String) -> URL { folder(host).appending(path: "threads", directoryHint: .isDirectory) }
    private func workspaceFile(_ host: String) -> URL { folder(host).appending(path: "workspace", directoryHint: .notDirectory) }
    private func threadFile(_ id: String, _ host: String) -> URL { threadFolder(host).appending(path: Self.name(id), directoryHint: .notDirectory) }

    /// An id from the Mac never becomes a path.
    static func name(_ id: String) -> String {
        SHA256.hash(data: Data(id.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    private func contents(_ folder: URL) -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey])) ?? []
    }

    private func put<T: Codable & Sendable>(_ value: T, key: String, at file: URL, host: String) {
        guard !removed.contains(host) else { return }
        let stamp = "\(Self.format) \(build) \(key)"
        let now = Date()
        pending[file] = {
            guard let json = try? JSONEncoder().encode(Envelope(key: stamp, savedAt: now, value: value)) else { return nil }
            return try? (json as NSData).compressed(using: .lzfse) as Data
        }
        guard writer == nil else { return }
        writer = Task { [delay] in
            try? await Task.sleep(for: delay)
            if !Task.isCancelled { self.flush() }
        }
    }

    private func read<T: Codable>(_ type: T.Type, at file: URL, key: String) -> Envelope<T>? {
        if pending[file] != nil { flush() }
        guard let data = try? Data(contentsOf: file) else { return nil }
        guard let json = try? (data as NSData).decompressed(using: .lzfse) as Data,
              let saved = try? JSONDecoder().decode(Envelope<T>.self, from: json),
              saved.key == "\(Self.format) \(build) \(key)"
        else {
            try? FileManager.default.removeItem(at: file)
            return nil
        }
        return saved
    }

    private func write(_ data: Data, to file: URL) {
        let files = FileManager.default
        if !files.fileExists(atPath: file.deletingLastPathComponent().path) {
            try? files.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            var top = root
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? top.setResourceValues(values)
        }
        #if os(iOS)
        try? data.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try? data.write(to: file, options: .atomic)
        #endif
    }

    private func drop(_ file: URL) {
        pending[file] = nil
        try? FileManager.default.removeItem(at: file)
    }

    /// Over the limits: the threads opened longest ago go first.
    private func trim() {
        var kept: [(url: URL, at: Date, bytes: Int)] = contents(root).flatMap { contents($0.appending(path: "threads", directoryHint: .isDirectory)) }.map { url in
            let v = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            return (url, v?.contentModificationDate ?? .distantPast, v?.fileSize ?? 0)
        }
        kept.sort { $0.at > $1.at }
        var total = 0
        for (i, f) in kept.enumerated() {
            total += f.bytes
            if i >= limits.threads || total > limits.bytes { try? FileManager.default.removeItem(at: f.url) }
        }
    }
}
