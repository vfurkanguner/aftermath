import AftermathKit
import Foundation
import Observation

/// What a message's "+" adds to: a new chat's draft, a thread's composer.
@MainActor
protocol TakesAttachments: AnyObject {
    var canAttachMore: Bool { get }
    func addPhoto(_ data: Data, name: String, mime: String)
    func addFiles(_ urls: [URL])
    func beginAttachmentWork() -> (epoch: Int, hostId: String)
    func endAttachmentWork()
    func isAttachmentWorkCurrent(epoch: Int, hostId: String) -> Bool
}

/// The photos and files a thread's next message takes along. They are copied into the app when
/// picked and uploaded at Send, once each.
@MainActor
@Observable
final class AttachmentTray: TakesAttachments {
    private(set) var items: [DraftAttachment] = []
    private(set) var failures: [String: String] = [:]
    private(set) var error: String?
    /// Shown before a file with secrets goes: the first Send warns, the second sends.
    private(set) var secretNotice: String?
    private(set) var preparing = 0
    @ObservationIgnored private var uploaded: [String: CommittedAttachment] = [:]
    /// Uploads a message left with: the Mac may hold them for it, whatever the answer was.
    @ObservationIgnored private var offered: Set<String> = []
    @ObservationIgnored private var warned: String?
    @ObservationIgnored private var epoch = 0

    var canAttachMore: Bool { items.count < NewChat.maxAttachments }

    func beginAttachmentWork() -> (epoch: Int, hostId: String) {
        preparing += 1
        return (epoch, "")
    }

    func endAttachmentWork() { preparing = max(0, preparing - 1) }

    func isAttachmentWorkCurrent(epoch: Int, hostId: String) -> Bool { self.epoch == epoch }

    func addPhoto(_ data: Data, name: String, mime: String) {
        guard canAttachMore else { error = NewChat.attachmentsFull; return }
        guard let kept = DraftStore.keep(data, name: name, mime: mime) else { error = "The photo couldn't be kept."; return }
        items.append(kept)
    }

    func addFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let started = beginAttachmentWork().epoch
        Task {
            defer { endAttachmentWork() }
            for url in urls {
                guard started == epoch else { return }
                guard canAttachMore else { error = NewChat.attachmentsFull; return }
                guard let kept = await DraftStore.keepAsync(fileAt: url) else {
                    if started == epoch { error = "\(url.lastPathComponent) couldn't be read." }
                    continue
                }
                guard started == epoch, canAttachMore else {
                    DraftStore.removeFile(kept.file)
                    return
                }
                items.append(kept)
            }
        }
    }

    func remove(_ a: DraftAttachment, on connection: HostConnection) {
        items.removeAll { $0.id == a.id }
        DraftStore.removeFile(a.file)
        failures[a.id] = nil
        warned = nil
        secretNotice = nil
        if let ref = uploaded.removeValue(forKey: a.id), !offered.contains(ref.id) { discard([ref.id], on: connection) }
    }

    func clearError() { error = nil }

    /// Uploads what isn't up yet; nil when it only warned of secrets.
    func upload(via client: RpcClient) async throws -> [String]? {
        error = nil
        var ids: [String] = []
        for a in items {
            if let done = uploaded[a.id] { ids.append(done.id); continue }
            failures[a.id] = nil
            do {
                let ref = try await AttachmentUpload.upload(file: DraftStore.url(a), name: a.name, mime: a.mime, via: client)
                uploaded[a.id] = ref
                ids.append(ref.id)
            } catch {
                guard let refused = AttachmentRejection(error) else { throw error }
                failures[a.id] = refused.words
                throw RpcFailure.badResponse("\(a.name): \(refused.words)")
            }
        }
        let secret = items.compactMap { a in uploaded[a.id].flatMap { $0.secrets.isEmpty ? nil : (a, $0.secrets) } }
        let key = secret.map(\.0.id).joined(separator: " ")
        if !key.isEmpty, warned != key {
            warned = key
            secretNotice = secret.map { AttachmentKinds.secretWarning(name: $0.0.name, secrets: $0.1) }.joined(separator: "; ")
                + ". Send again to send it anyway, or remove it."
            return nil
        }
        offered.formUnion(ids)
        return ids
    }

    /// They went with a message.
    func sent(_ ids: [String]) {
        let gone = Set(uploaded.filter { ids.contains($0.value.id) }.keys)
        for a in items where gone.contains(a.id) { DraftStore.removeFile(a.file) }
        items.removeAll { gone.contains($0.id) }
        for id in gone { uploaded[id] = nil }
        warned = nil
        secretNotice = nil
    }

    /// The Mac may have restarted: uploads it kept in memory are gone, so nothing names them again.
    /// They are not discarded: a message that took them may have arrived without its answer. The Mac
    /// clears away what no message took.
    func forgetUploads() { uploaded = [:] }

    /// The thread closed with something still in the tray.
    func close(on connection: HostConnection) {
        epoch += 1
        discard(uploaded.values.map(\.id).filter { !offered.contains($0) }, on: connection)
        uploaded = [:]
        for a in items { DraftStore.removeFile(a.file) }
        items = []
        failures = [:]
        warned = nil
        secretNotice = nil
        error = nil
    }

    private func discard(_ ids: [String], on connection: HostConnection) {
        guard !ids.isEmpty else { return }
        Task {
            guard let client = try? await connection.connectedClient() else { return }
            for id in ids { await AttachmentUpload.discard(id, via: client) }
        }
    }
}
