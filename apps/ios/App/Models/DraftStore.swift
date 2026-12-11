import AftermathKit
import Foundation

/// Where the new-chat and new-card drafts live (spec §12: a draft survives the app going to the
/// background, and a relaunch). The drafts are small JSON in the app's defaults: one chat draft per
/// host, one card draft per host and project; a draft's photos and files are kept in Application
/// Support/Drafts.
@MainActor
enum DraftStore {
    private static let defaults = UserDefaults.standard

    private static func chatKey(_ hostId: String) -> String { "draft.newChat.\(hostId)" }
    private static func cardKey(_ hostId: String, _ projectId: String) -> String { NewCardDraft.storeKey(hostId: hostId, projectId: projectId) }

    static func chat(_ hostId: String) -> NewChatDraft? { read(chatKey(hostId)) }

    static func saveChat(_ draft: NewChatDraft, hostId: String) {
        write(draft, chatKey(hostId))
    }

    /// The draft went (sent): forgotten, with its photos.
    static func clearChat(_ hostId: String) {
        for a in chat(hostId)?.attachments ?? [] { removeFile(a.file) }
        defaults.removeObject(forKey: chatKey(hostId))
    }

    static func card(_ hostId: String, projectId: String) -> NewCardDraft? {
        migrateLegacyCard(hostId)
        return read(cardKey(hostId, projectId))
    }

    /// The host's last column and agent/model choice: a project with no draft starts from it.
    static func cardSeed(_ hostId: String) -> NewCardDraft? {
        migrateLegacyCard(hostId)
        return read(NewCardDraft.seedStoreKey(hostId: hostId))
    }

    static func saveCard(_ draft: NewCardDraft, hostId: String) {
        guard let projectId = draft.projectId else { return }
        write(draft, cardKey(hostId, projectId))
        write(draft.seed, NewCardDraft.seedStoreKey(hostId: hostId))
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
        if let move, let projectId = move.projectId { write(move, cardKey(hostId, projectId)) }
        if defaults.object(forKey: NewCardDraft.seedStoreKey(hostId: hostId)) == nil {
            write(seed, NewCardDraft.seedStoreKey(hostId: hostId))
        }
    }

    static func clearCard(_ hostId: String, projectId: String) { defaults.removeObject(forKey: cardKey(hostId, projectId)) }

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

    /// Keeps a copy of a picked document (any type), so the draft survives the picker's URL going
    /// away; nil when it can't be read or written. `url` may be security-scoped (Files, iCloud).
    /// The read is coordinated: a file provider's file not yet on the phone (iCloud Drive) is
    /// downloaded first, never copied as its placeholder.
    static func keep(fileAt url: URL) -> DraftAttachment? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let id = UUID().uuidString
        let name = url.lastPathComponent
        let ext = url.pathExtension
        let file = ext.isEmpty ? id : "\(id).\(ext)"
        let dest = folder.appendingPathComponent(file)
        var coordinationError: NSError?
        var copyError: Error?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { readable in
            do {
                try FileManager.default.copyItem(at: readable, to: dest)
            } catch {
                copyError = error
            }
        }
        guard coordinationError == nil, copyError == nil else {
            try? FileManager.default.removeItem(at: dest)
            return nil
        }
        try? (dest as NSURL).setResourceValue(URLFileProtection.completeUntilFirstUserAuthentication, forKey: .fileProtectionKey)
        let size = (try? dest.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        return DraftAttachment(id: id, file: file, name: name, mime: AttachmentKinds.mime(forName: name), size: size)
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

    private static func write<T: Encodable>(_ value: T, _ key: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        defaults.set(data, forKey: key)
    }
}
