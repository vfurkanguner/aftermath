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
final class NewChatModel {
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
        if let projectId { d.projectId = projectId }
        if let p = d.projectId, !host.projects.contains(where: { $0.id == p }) { d.projectId = nil }
        draft = d
    }

    /// Another host picked (the hosts screen with several Macs): its own draft and options.
    func switchHost(_ other: HostModel) {
        guard other.id != host.id else { return }
        host = other
        draft = DraftStore.chat(other.id) ?? NewChatDraft()
        error = nil
        loadOptions()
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

    var canSend: Bool { draft.canSend && choice != nil && !sending && host.isConnected }

    func addPhoto(_ data: Data, name: String, mime: String) {
        guard let kept = DraftStore.keep(data, name: name, mime: mime) else {
            error = "The photo couldn't be kept."
            return
        }
        draft.attachments.append(kept)
    }

    func removePhoto(_ a: DraftAttachment) {
        draft.attachments.removeAll { $0.id == a.id }
        DraftStore.removeFile(a.file)
    }

    func clearError() { error = nil }

    /// Send: photos up, `CreateThread`, the first message. On success the draft is gone and the
    /// result says which thread to open (and the words, when the first message didn't go).
    func send() async -> (threadId: String, unsent: String?, unsentError: String?)? {
        guard canSend, let choice, let projectId = draft.projectId else { return nil }
        sending = true
        error = nil
        defer { sending = false; status = nil }
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let client = try await host.connection.connectedClient()
            var ids: [String] = []
            for (i, a) in draft.attachments.enumerated() {
                status = "Uploading photo \(i + 1) of \(draft.attachments.count)…"
                guard let data = DraftStore.data(a) else { throw RpcFailure.badResponse("photo missing") }
                ids.append(try await AttachmentUpload.upload(data, name: a.name, mime: a.mime, via: client))
            }
            status = "Starting…"
            let result = try await NewChat.start(text: text, projectId: projectId, choice: choice, attachmentIds: ids, via: client)
            // The photos went with it; the next chat keeps the project and the choices.
            DraftStore.clearChat(host.id)
            draft = NewChatDraft(projectId: projectId, choice: draft.choice)
            return (result.threadId, result.sendError == nil ? nil : text, result.sendError.map { NewChat.words($0, hostName: host.name) })
        } catch {
            self.error = NewChat.words(error, hostName: host.name)
            return nil
        }
    }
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
