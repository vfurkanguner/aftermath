import AftermathKit
import Foundation
import Observation

/// The host's new-chat choices (`GetNewChatOptions`), read once per sheet; shared by the new-chat
/// and new-card sheets.
@MainActor
@Observable
final class ChatOptionsLoader {
    private(set) var options: NewChatOptions?
    private(set) var error: String?
    private(set) var loading = false

    func load(_ host: HostModel) {
        guard !loading else { return }
        loading = true
        error = nil
        let conn = host.connection
        let name = host.name
        Task {
            do {
                let client = try await conn.connectedClient()
                options = try await NewChat.options(via: client)
            } catch {
                self.error = NewChat.words(error, hostName: name)
            }
            loading = false
        }
    }
}

/// One new-chat sheet (spec §12): the draft (kept as it changes), the options, Send.
@MainActor
@Observable
final class NewChatModel: TakesAttachments {
    private(set) var host: HostModel
    var draft: NewChatDraft {
        didSet { if draft != oldValue { DraftStore.saveChat(draft, hostId: host.id) } }
    }
    let options = ChatOptionsLoader()
    private(set) var sending = false
    private(set) var status: String?
    private(set) var error: String?

    init(host: HostModel, projectId: String?) {
        self.host = host
        var d = DraftStore.chat(host.id) ?? NewChatDraft()
        // Opened from a project: that project; else the draft's own (asked first when none).
        if let projectId { d.pick(host.project(for: projectId)?.isGeneral == true ? nil : projectId) }
        if let p = d.projectId, !host.projects.contains(where: { $0.id == p }) { d.unpick() }
        if d.withoutProject == true, !host.offersNoProject { d.unpick() }
        draft = d
    }

    /// Another host picked (the hosts screen with several Macs): its own draft and options.
    func switchHost(_ other: HostModel) {
        guard other.id != host.id else { return }
        // What the old host holds for this draft (a Send that only warned) goes with it.
        discardUploaded()
        draftEpoch += 1
        host = other
        draft = DraftStore.chat(other.id) ?? NewChatDraft()
        error = nil
        uploaded = [:]
        failures = [:]
        secretsWarned = nil
        secretNotice = nil
        loadOptions()
    }

    /// The attachments already committed on the host for a Send that only warned are discarded
    /// there (the sheet went, the host changed, the connection came back): a text file with
    /// secrets never stays on the Mac unsent. The draft keeps its files; the next Send uploads again.
    func discardUploaded() {
        guard !sending, !uploaded.isEmpty else { return }
        let ids = uploaded.values.map(\.id)
        uploaded = [:]
        secretsWarned = nil
        secretNotice = nil
        let conn = host.connection
        Task {
            guard let client = try? await conn.connectedClient() else { return }
            for id in ids { await AttachmentUpload.discard(id, via: client) }
        }
    }

    func loadOptions() {
        options.load(host)
    }

    /// The draft's choice, made valid against the options (the Mac's defaults until changed).
    var choice: ChatChoice? {
        guard let o = options.options else { return nil }
        return o.resolve(draft.choice)
    }

    func setChoice(_ update: (inout ChatChoice) -> Void) {
        guard var c = choice else { return }
        update(&c)
        draft.choice = c
    }

    /// A cloud host that sleeps is woken by Send; its choices are read then.
    var canSend: Bool { draft.canSend && !sending && attachingCount == 0 && (host.isConnected ? choice != nil : host.cloud?.answersLater == true) }

    /// Send waits for the host to wake. Nothing went yet: the sheet may still close.
    private(set) var waking = false

    /// Incremented on host switch, send completion, or sheet dismiss so stale async file/photo
    /// attachment tasks never mutate another host's or the next chat's draft.
    private(set) var draftEpoch: Int = 0
    /// Number of in-flight async file/photo attachment preparations blocking Send.
    private(set) var attachingCount: Int = 0

    func beginAttachmentWork() -> (epoch: Int, hostId: String) {
        attachingCount += 1
        return (draftEpoch, host.id)
    }

    func endAttachmentWork() {
        attachingCount = max(0, attachingCount - 1)
    }

    func isAttachmentWorkCurrent(epoch: Int, hostId: String) -> Bool {
        draftEpoch == epoch && host.id == hostId
    }

    func cancelPendingAttachments() {
        draftEpoch += 1
    }

    /// What each attachment uploaded to: kept between a Send that only warned and the next, so the
    /// second Send doesn't upload again. Keyed by the draft attachment's id.
    private var uploaded: [String: CommittedAttachment] = [:]
    /// An attachment the host refused, by its id: its chip says why ("Too large — PDFs up to 25 MB").
    private(set) var failures: [String: String] = [:]
    /// The secret files the owner was warned of (their ids): Send again with the same set sends.
    private var secretsWarned: String?
    /// The warning shown before a text file with secrets is sent (the desktop's rule: the first
    /// Send warns, the second sends).
    private(set) var secretNotice: String?

    var canAttachMore: Bool { draft.attachments.count < NewChat.maxAttachments }

    func addPhoto(_ data: Data, name: String, mime: String) {
        guard canAttachMore else { error = NewChat.attachmentsFull; return }
        guard let kept = DraftStore.keep(data, name: name, mime: mime) else {
            error = "The photo couldn't be kept."
            return
        }
        draft.attachments.append(kept)
    }

    /// Files from the document picker (any type), copied off the main thread into the draft; the host
    /// judges each by its bytes at Send.
    func addFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let token = beginAttachmentWork()
        Task {
            defer { endAttachmentWork() }
            for url in urls {
                guard isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { return }
                guard canAttachMore else { error = NewChat.attachmentsFull; return }
                guard let kept = await DraftStore.keepAsync(fileAt: url) else {
                    if isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) {
                        error = "\(url.lastPathComponent) couldn't be read."
                    }
                    continue
                }
                guard isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else {
                    DraftStore.removeFile(kept.file)
                    return
                }
                guard canAttachMore else {
                    DraftStore.removeFile(kept.file)
                    error = NewChat.attachmentsFull
                    return
                }
                draft.attachments.append(kept)
            }
        }
    }

    func remove(_ a: DraftAttachment) {
        draft.attachments.removeAll { $0.id == a.id }
        DraftStore.removeFile(a.file)
        failures[a.id] = nil
        if let ref = uploaded.removeValue(forKey: a.id) {
            let conn = host.connection
            Task { if let client = try? await conn.connectedClient() { await AttachmentUpload.discard(ref.id, via: client) } }
        }
        refreshSecretNotice()
    }

    func clearError() { error = nil }

    /// The warning for the uploaded files with secrets, while the owner has been warned of exactly them.
    private func refreshSecretNotice() {
        let items = draft.attachments.compactMap { a in uploaded[a.id].flatMap { $0.secrets.isEmpty ? nil : (a, $0.secrets) } }
        let key = items.map(\.0.id).joined(separator: " ")
        guard !key.isEmpty, key == secretsWarned else { secretNotice = nil; return }
        secretNotice = items.map { AttachmentKinds.secretWarning(name: $0.0.name, secrets: $0.1) }.joined(separator: "; ")
            + ". Send again to send it anyway, or remove it."
    }

    /// Send: attachments up, `CreateThread`, the first message. On success the draft is gone and the
    /// result says which thread to open (and the words, when the first message didn't go). A text
    /// file the host found secrets in stops the first Send with a warning; the next one sends.
    func send() async -> (threadId: String, unsent: String?, unsentError: String?)? {
        guard canSend else { return nil }
        sending = true
        error = nil
        defer { sending = false; status = nil }
        do {
            let epoch = draftEpoch
            waking = !host.isConnected
            defer { waking = false }
            let client = try await host.readyClient()
            let known: NewChatOptions = if let read = options.options { read } else { try await NewChat.options(via: client) }
            waking = false
            // Closed, or its words taken out, while the host woke: nothing is sent.
            guard draftEpoch == epoch, draft.canSend, attachingCount == 0 else { return nil }
            let choice = known.resolve(draft.choice)
            let projectId = draft.projectId
            let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
            var ids: [String] = []
            let all = draft.attachments
            for (i, a) in all.enumerated() {
                if let done = uploaded[a.id] { ids.append(done.id); continue }
                status = "Uploading \(a.isImage ? "photo" : "file") \(i + 1) of \(all.count)…"
                failures[a.id] = nil
                do {
                    // Photos and documents alike are kept as files: streamed a chunk at a time, so a
                    // 40 MB PNG from Files is never read whole before the host judges its size.
                    let ref = try await AttachmentUpload.upload(file: DraftStore.url(a), name: a.name, mime: a.mime, via: client)
                    uploaded[a.id] = ref
                    ids.append(ref.id)
                } catch {
                    guard let refused = AttachmentRejection(error) else { throw error }
                    failures[a.id] = refused.words
                    throw AttachmentFailed(name: a.name, words: refused.words)
                }
            }
            let secretIds = all.filter { !(uploaded[$0.id]?.secrets.isEmpty ?? true) }.map(\.id).joined(separator: " ")
            if !secretIds.isEmpty, secretsWarned != secretIds {
                secretsWarned = secretIds
                refreshSecretNotice()
                return nil
            }
            status = "Starting…"
            let result = try await NewChat.start(text: text, projectId: projectId, choice: choice, attachmentIds: ids, via: client)
            LiveCoordinator.shared.started(on: host, projectId: projectId)
            // The attachments went with it; the next chat keeps the project and the choices.
            draftEpoch += 1
            DraftStore.clearChat(host.id)
            var next = NewChatDraft(choice: draft.choice)
            next.pick(projectId)
            draft = next
            uploaded = [:]
            failures = [:]
            secretsWarned = nil
            secretNotice = nil
            return (result.threadId, result.sendError == nil ? nil : text, result.sendError.map { NewChat.words($0, hostName: host.name) })
        } catch let failed as AttachmentFailed {
            self.error = "\(failed.name): \(failed.words)"
            return nil
        } catch is WakeFailure {
            // Said by the sheet's `CloudNotice`.
            return nil
        } catch {
            self.error = NewChat.words(error, hostName: host.name)
            return nil
        }
    }
}

/// An attachment the host refused at Send: the sheet names it.
private struct AttachmentFailed: Error {
    let name: String
    let words: String
}

/// One new-card sheet: title, description, the column and the same options; Create makes the card,
/// never starts it (starting stays a separate move, as on the Mac).
@MainActor
@Observable
final class NewCardModel {
    let host: HostModel
    var draft: NewCardDraft {
        didSet { if draft != oldValue { DraftStore.saveCard(draft, hostId: host.id) } }
    }
    let options = ChatOptionsLoader()
    private(set) var creating = false
    private(set) var error: String?

    init(host: HostModel, projectId: String) {
        self.host = host
        // Each project keeps its own card draft: opening '+' elsewhere never wipes this one.
        // A project with none starts from the host's last column and agent/model choice.
        var d = DraftStore.card(host.id, projectId: projectId)
            ?? NewCardDraft.fresh(projectId: projectId, seed: DraftStore.cardSeed(host.id))
        d.projectId = projectId
        draft = d
    }

    var choice: ChatChoice? {
        guard let o = options.options else { return nil }
        var c = o.resolve(draft.choice)
        if c.mode == .plan { c.mode = .ask }
        return c
    }

    func setChoice(_ update: (inout ChatChoice) -> Void) {
        guard var c = choice else { return }
        update(&c)
        draft.choice = c
    }

    var canCreate: Bool { draft.canCreate && choice != nil && !creating && host.isConnected }

    func create() async -> BoardCard? {
        guard canCreate, let choice else { return nil }
        creating = true
        error = nil
        defer { creating = false }
        do {
            let client = try await host.connection.connectedClient()
            let card = try await NewChat.createCard(draft, choice: choice, via: client)
            if let projectId = draft.projectId { DraftStore.clearCard(host.id, projectId: projectId) }
            return card
        } catch {
            self.error = NewChat.words(error, hostName: host.name)
            return nil
        }
    }
}
