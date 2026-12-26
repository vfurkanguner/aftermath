import AftermathKit
import Foundation
import UIKit

/// Where the new-chat and new-card drafts live (spec §12: a draft survives the app going to the
/// background, and a relaunch). The drafts are small JSON in the app's defaults: one chat draft per
/// host, one card draft per host and project; a draft's photos and files are kept in Application
/// Support/Drafts.
@MainActor
enum DraftStore {
    private static let defaults = UserDefaults.standard
    private static let debounceDelay: Duration = .milliseconds(300)
    private static var pendingWrites: [String: () -> Void] = [:]
    private static var pendingTasks: [String: Task<Void, Never>] = [:]
    private static var backgroundObserverInstalled = false

    private static func installBackgroundFlushIfNeeded() {
        guard !backgroundObserverInstalled else { return }
        backgroundObserverInstalled = true
        NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { DraftStore.flushPending() }
        }
    }

    private static func scheduleWrite<T: Encodable & Sendable>(_ value: T, _ key: String) {
        installBackgroundFlushIfNeeded()
        pendingWrites[key] = { writeNow(value, key) }
        pendingTasks[key]?.cancel()
        pendingTasks[key] = Task { @MainActor in
            try? await Task.sleep(for: debounceDelay)
            guard !Task.isCancelled else { return }
            pendingTasks.removeValue(forKey: key)
            pendingWrites.removeValue(forKey: key)?()
        }
    }

    /// Commits any debounced draft writes immediately (called on sheet disappear, clear, and app resign-active).
    static func flushPending() {
        for task in pendingTasks.values { task.cancel() }
        pendingTasks.removeAll()
        let writes = pendingWrites
        pendingWrites.removeAll()
        for commit in writes.values { commit() }
    }

    private static func cancelPending(_ key: String) {
        pendingTasks.removeValue(forKey: key)?.cancel()
        pendingWrites.removeValue(forKey: key)
    }

    private static func chatKey(_ hostId: String) -> String { "draft.newChat.\(hostId)" }
    private static func cardKey(_ hostId: String, _ projectId: String) -> String { NewCardDraft.storeKey(hostId: hostId, projectId: projectId) }

    static func chat(_ hostId: String) -> NewChatDraft? {
        flushPending()
        return read(chatKey(hostId))
    }

    static func saveChat(_ draft: NewChatDraft, hostId: String) {
        scheduleWrite(draft, chatKey(hostId))
    }

    /// The draft went (sent): forgotten, with its photos.
    static func clearChat(_ hostId: String) {
        let key = chatKey(hostId)
        for a in chat(hostId)?.attachments ?? [] { removeFile(a.file) }
        cancelPending(key)
        defaults.removeObject(forKey: key)
    }

    static func card(_ hostId: String, projectId: String) -> NewCardDraft? {
        flushPending()
        migrateLegacyCard(hostId)
        return read(cardKey(hostId, projectId))
    }

    /// The host's last column and agent/model choice: a project with no draft starts from it.
    static func cardSeed(_ hostId: String) -> NewCardDraft? {
        flushPending()
        migrateLegacyCard(hostId)
        return read(NewCardDraft.seedStoreKey(hostId: hostId))
    }

    static func saveCard(_ draft: NewCardDraft, hostId: String) {
        guard let projectId = draft.projectId else { return }
        scheduleWrite(draft, cardKey(hostId, projectId))
        scheduleWrite(draft.seed, NewCardDraft.seedStoreKey(hostId: hostId))
    }

    /// Once per host: the draft kept under the old one-per-host key moves to its project's key (a
    /// half-written card survives the update) and seeds the column and choice; then the old key goes.
    private static func migrateLegacyCard(_ hostId: String) {
        let legacyKey = NewCardDraft.legacyStoreKey(hostId: hostId)
        guard defaults.object(forKey: legacyKey) != nil else { return }
        defer { defaults.removeObject(forKey: legacyKey) }
        guard let legacy: NewCardDraft = read(legacyKey) else { return }
        let (move, seed) = NewCardDraft.migrate(legacy: legacy) { projectId in
            defaults.object(forKey: cardKey(hostId, projectId)) != nil
        }
        if let move, let projectId = move.projectId { writeNow(move, cardKey(hostId, projectId)) }
        if defaults.object(forKey: NewCardDraft.seedStoreKey(hostId: hostId)) == nil {
            writeNow(seed, NewCardDraft.seedStoreKey(hostId: hostId))
        }
    }

    static func clearCard(_ hostId: String, projectId: String) {
        let key = cardKey(hostId, projectId)
        cancelPending(key)
        defaults.removeObject(forKey: key)
    }

    /// The Mac was unpaired: its drafts go, with their files.
    static func clear(_ hostId: String) {
        clearChat(hostId)
        let cards = NewCardDraft.legacyStoreKey(hostId: hostId)
        for key in defaults.dictionaryRepresentation().keys where key == cards || key.hasPrefix(cards + ".") { defaults.removeObject(forKey: key) }
        defaults.removeObject(forKey: NewCardDraft.seedStoreKey(hostId: hostId))
    }

    private static var swept = false

    /// Once, when the app first shows: files no draft names (a thread's, when the app was ended with
    /// them picked) go. Not at launch: a launch behind the lock screen may not read the drafts yet.
    static func sweep() {
        guard !swept else { return }
        swept = true
        flushPending()
        let drafts = defaults.dictionaryRepresentation().filter { $0.key.hasPrefix("draft.") }.values
            .compactMap { ($0 as? Data).map { String(decoding: $0, as: UTF8.self) } }
        for file in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] {
            let id = (file as NSString).deletingPathExtension
            if !drafts.contains(where: { $0.contains(id) }) { removeFile(file) }
        }
    }

    // MARK: photos

    static var folder: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let url = base.appendingPathComponent("Drafts", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    /// Keeps a picked photo; nil when it can't be written.
    static func keep(_ data: Data, name: String, mime: String) -> DraftAttachment? {
        let id = UUID().uuidString
        let ext = (name as NSString).pathExtension.isEmpty ? "jpg" : (name as NSString).pathExtension
        let file = "\(id).\(ext)"
        do {
            try data.write(to: folder.appendingPathComponent(file), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            return nil
        }
        return DraftAttachment(id: id, file: file, name: name, mime: mime, size: data.count)
    }

    /// Keeps a copy of a picked document (any type) off the main thread so `NSFileCoordinator` /
    /// iCloud downloads never stall the UI or trip the iOS watchdog.
    static func keepAsync(fileAt url: URL) async -> DraftAttachment? {
        let destFolder = folder
        return await Task.detached(priority: .userInitiated) {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let id = UUID().uuidString
            let name = url.lastPathComponent
            let ext = url.pathExtension
            let file = ext.isEmpty ? id : "\(id).\(ext)"
            let dest = destFolder.appendingPathComponent(file)
            guard let size = PickedFile.copy(url, to: dest) else { return nil }
            try? (dest as NSURL).setResourceValue(URLFileProtection.completeUntilFirstUserAuthentication, forKey: .fileProtectionKey)
            return DraftAttachment(id: id, file: file, name: name, mime: AttachmentKinds.mime(forName: name), size: size)
        }.value
    }

    static func url(_ a: DraftAttachment) -> URL { folder.appendingPathComponent(a.file) }

    static func data(_ a: DraftAttachment) -> Data? {
        try? Data(contentsOf: url(a))
    }

    /// Its size: as kept, else (a draft from before sizes were kept) the file's.
    static func size(_ a: DraftAttachment) -> Int? {
        a.size ?? (try? url(a).resourceValues(forKeys: [.fileSizeKey]).fileSize)
    }

    static func removeFile(_ file: String) {
        try? FileManager.default.removeItem(at: folder.appendingPathComponent(file))
    }

    // MARK: coding

    private static func read<T: Decodable>(_ key: String) -> T? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private static func writeNow<T: Encodable>(_ value: T, _ key: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        defaults.set(data, forKey: key)
    }
}
