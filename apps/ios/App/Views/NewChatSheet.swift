import AftermathDesign
import AftermathKit
import SwiftUI

/// A thread to open after a new chat was started (and the words, when its first message didn't go).
struct OpenedThread: Hashable, Identifiable {
    let hostId: String
    let threadId: String
    var unsent: String?
    var unsentError: String?

    var id: String { "\(hostId)/\(threadId)" }
}

/// A new thread: the mark and "What should we build?", then the project, the worktree and the same
/// composer a thread has. Send makes the thread, sends the first message and opens it. The draft is
/// kept as it changes, so it survives the background.
struct NewChatSheet: View {
    let hosts: [HostModel]
    let onOpen: (OpenedThread) -> Void
    @State private var model: NewChatModel
    @FocusState private var focused: Bool
    @State private var covered = false
    @State private var sheet: Sheet?
    @State private var dictation = Dictation()
    @State private var dictationError: String?
    @Environment(\.dismiss) private var dismiss

    private enum Sheet: Identifiable {
        case project, mode, model
        var id: Self { self }
    }

    init(hosts: [HostModel], host: HostModel, projectId: String?, onOpen: @escaping (OpenedThread) -> Void) {
        self.hosts = hosts
        self.onOpen = onOpen
        _model = State(initialValue: NewChatModel(host: host, projectId: projectId))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            // The mark sits in the middle of what the keyboard leaves.
            GeometryReader { geo in
                ScrollView {
                    NewChatStart()
                        .padding(.vertical, Theme.Space.s4)
                        .frame(maxWidth: .infinity, minHeight: geo.size.height)
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.interactively)
            }
            bottom
        }
        .background(Theme.bg.ignoresSafeArea())
        .readsAtMessageSize()
        .sheet(item: $sheet) { which in
            switch which {
            case .project: ProjectSheet(host: model.host, selected: model.draft.projectId, none: model.draft.withoutProject == true) { model.draft.pick($0) }
            case .mode:
                ModeSheet(agent: shortName, modes: ThreadAgent.modes, current: model.choice?.mode) { mode in model.setChoice { $0.mode = mode } }
            case .model:
                ModelSheet(options: model.options.options, agent: model.choice?.agent, model: model.choice?.model, effort: model.choice?.effort, accountId: model.choice?.accountId, accounts: true) { change in
                    model.setChoice {
                        $0.agent = change.agent
                        $0.model = change.model
                        $0.effort = change.effort
                        $0.accountId = change.accountId
                    }
                }
            }
        }
        .onAppear {
            model.loadOptions()
            pickDefaultProject()
        }
        .onChange(of: model.host.id) { pickDefaultProject() }
        .onChange(of: model.host.projects.map(\.id)) { pickDefaultProject() }
        .onChange(of: model.host.workspace == nil) { pickDefaultProject() }
        .onChange(of: model.draft.text) { dictation.edited() }
        // Uploads kept for a Send that only warned go when the sheet does. Not when it is only
        // covered by its own camera (a full-screen cover fires onDisappear too) or the file picker.
        .onDisappear {
            dictation.done()
            DraftStore.flushPending()
            guard !covered else { return }
            model.cancelPendingAttachments()
            model.discardUploaded()
        }
        // Opened offline: the options are read once the host is back. Back after a drop (the Mac may
        // have restarted): kept uploads are discarded, so the next Send never names ids it lost.
        .onChange(of: model.host.isConnected) { _, connected in
            guard connected else { return }
            model.discardUploaded()
            if model.options.options == nil { model.loadOptions() }
        }
        .task {
            // The keyboard up at once (spec §12).
            try? await Task.sleep(for: .milliseconds(300))
            if sheet == nil { focused = true }
        }
        .interactiveDismissDisabled(model.sending && !model.waking)
    }

    /// Nothing picked yet (a first chat, or the last project is gone): the Mac's first, or no
    /// project once its list is read and has none.
    private func pickDefaultProject() {
        let host = model.host
        model.draft.pickDefault(projects: host.projects.map(\.id), mayGoWithout: host.offersNoProject && host.workspace != nil)
    }

    private var header: some View {
        HStack(spacing: Theme.Space.s2) {
            CircleButton(.close, label: "Close") { dismiss() }
                .disabled(model.sending && !model.waking)
                .accessibilityIdentifier("new-chat-cancel")
            Spacer(minLength: 0)
            let others = hosts.filter(\.offersNewChat)
            HeaderPicker(model.host.name, choosable: others.count > 1 && !model.sending, identifier: "new-chat-host") {
                Picker("Mac", selection: Binding(get: { model.host.id }, set: { id in
                    if let h = hosts.first(where: { $0.id == id }) { model.switchHost(h) }
                })) {
                    ForEach(others) { h in Text(h.name).tag(h.id) }
                }
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s1_5)
    }

    // MARK: the message

    private var bottom: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            if let status = model.status {
                HStack(spacing: Theme.Space.s2) {
                    Spinner()
                    Text(status.replacingOccurrences(of: "…", with: ""))
                }
                .font(Theme.Typeface.md)
                .foregroundStyle(Theme.textTertiary)
                .padding(.horizontal, Theme.Space.s2)
            }
            if let notice = model.secretNotice {
                InlineNotice(text: notice)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("new-chat-secret-warning")
            }
            if let error = model.error ?? dictationError {
                InlineError(text: error) {
                    model.clearError()
                    dictationError = nil
                }
            } else if let cloud = model.host.cloud {
                CloudNotice(host: model.host, cloud: cloud)
                    .padding(.horizontal, Theme.Space.s2)
            } else if let error = model.options.error {
                InlineError(text: error, dismiss: nil)
            } else if !model.host.isConnected {
                InlineError(text: model.host.stateText, dismiss: nil)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Theme.Space.s2) {
                    Button { sheet = .project } label: { ProjectChip(name: projectName, icon: noProject ? .chat : .folder).frame(minHeight: Theme.Size.touch).contentShape(Rectangle()) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Project, \(projectName)")
                        .accessibilityHint("Choose another project")
                        .accessibilityIdentifier("new-chat-project")
                    if let choice = model.choice, !noProject {
                        Button { model.setChoice { $0.worktree.toggle() } } label: {
                            Chip(text: "Worktree", icon: .branch, on: choice.worktree)
                                .frame(minHeight: Theme.Size.touch).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(choice.worktree ? .isSelected : [])
                        .accessibilityValue(choice.worktree ? "On" : "Off")
                        .accessibilityIdentifier("choice-worktree")
                    }
                }
            }
            if dictation.denied {
                MicOffCard { dictation.denied = false }
            } else {
                composer
            }
        }
        .padding(.horizontal, Theme.Size.composerSide)
        .padding(.bottom, Theme.Space.s2)
    }

    private var composer: some View {
        @Bindable var model = model
        return ComposerCard(dictating: dictation.on) {
            if !model.draft.attachments.isEmpty {
                AttachmentStrip(items: model.draft.attachments, failures: model.failures, locked: model.sending) { model.remove($0) }
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.vertical, Theme.Space.s2)
            }
            MessageField(placeholder: dictation.on ? "Listening" : "Message \(shortName)", text: $model.draft.text, identifier: "new-chat-input", focused: $focused, finder: dictation.field)
            if let listener = dictation.listener {
                DictationRow(listener: listener, startedAt: dictation.startedAt, sendLabel: "Send", canSend: model.canSend) {
                    dictation.cancel()
                } done: {
                    dictation.done()
                    focused = true
                } send: {
                    dictation.done()
                    Task { await send() }
                }
            } else {
                HStack(spacing: Theme.Space.s1) {
                    AttachMenu(to: model, covered: $covered)
                    if let choice = model.choice {
                        ModeButton(mode: choice.mode, identifier: "choice-mode") { sheet = .mode }
                    }
                    Spacer(minLength: Theme.Space.s1)
                    if let choice = model.choice {
                        let option = model.options.options?.agent(choice.agent)?.models.first { $0.id == choice.model }
                        ModelButton(
                            agent: choice.agent, model: option?.label ?? choice.model,
                            effort: ThreadAgent.effortShown(option: option, chosen: choice.effort).map(ThreadAgent.effortLabel),
                            identifier: "choice-model"
                        ) { sheet = .model }
                    } else if model.options.error == nil, model.host.cloud == nil {
                        Spinner()
                    }
                    if VoiceSupport.available {
                        MicButton { dictation.start($model.draft.text) { dictationError = $0 } }
                            .disabled(model.sending)
                    }
                    RoundAction(icon: .arrowUp, label: "Send", busy: model.sending) { Task { await send() } }
                        .disabled(!model.canSend)
                        .accessibilityIdentifier("new-chat-send")
                }
                .padding(.horizontal, Theme.Space.s1_5)
            }
        }
    }

    private var noProject: Bool { model.draft.withoutProject == true }

    private var projectName: String {
        noProject ? "No project" : model.host.projects.first { $0.id == model.draft.projectId }?.name ?? "Project"
    }

    private var shortName: String {
        let label = model.choice.flatMap { model.options.options?.agent($0.agent)?.label } ?? "Claude"
        return label.split(separator: " ").first.map(String.init) ?? label
    }

    private func send() async {
        guard let out = await model.send() else { return }
        dismiss()
        onOpen(OpenedThread(hostId: model.host.id, threadId: out.threadId, unsent: out.unsent, unsentError: out.unsentError))
    }
}

/// The Mac's projects, to pick one: a letter on its colour, the name and where it is. "No project"
/// comes first, for the Mac's owner.
struct ProjectSheet: View {
    let host: HostModel
    let selected: String?
    /// "No project" is the one picked.
    let none: Bool
    let pick: (String?) -> Void
    @State private var query = ""
    @FocusState private var searching: Bool
    @Environment(\.dismiss) private var dismiss

    private var shown: [Project] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return q.isEmpty ? host.projects : host.projects.filter { $0.name.localizedCaseInsensitiveContains(q) || ($0.path ?? "").localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            SheetHeader("Project", identifier: "new-chat-project-back") { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s4) {
                    // Nothing to search in a handful.
                    if host.projects.count > 5 {
                        SearchField(text: $query, prompt: "Search projects", identifier: "new-chat-project-search", focused: $searching)
                    }
                    if offersNone {
                        RowGroup(fill: Theme.hover) {
                            Button {
                                pick(nil)
                                dismiss()
                            } label: { noneRow }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(none ? .isSelected : [])
                                .accessibilityIdentifier("new-chat-no-project")
                        }
                    }
                    if shown.isEmpty {
                        Text(!query.isEmpty ? "No project matches" : host.isConnected ? "No projects on \(host.name)" : host.stateText)
                            .font(Theme.Typeface.body)
                            .foregroundStyle(Theme.textTertiary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, Theme.Space.s8)
                    } else {
                        RowGroup(fill: Theme.hover) {
                            ForEach(Array(shown.enumerated()), id: \.element.id) { i, p in
                                if i > 0 { RowDivider() }
                                Button {
                                    pick(p.id)
                                    dismiss()
                                } label: { row(p) }
                                    .buttonStyle(.plain)
                                    .accessibilityAddTraits(p.id == selected ? .isSelected : [])
                                    .accessibilityIdentifier("new-chat-project-\(p.id)")
                            }
                        }
                    }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s3)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .appSheet([.medium, .large])
    }

    private var offersNone: Bool {
        host.offersNoProject && query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var noneRow: some View {
        HStack(spacing: Theme.Space.s3) {
            Icon(.chat)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: Theme.Size.tile, height: Theme.Size.tile)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text("No project").font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                Text("A thread without files").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
            }
            .lineLimit(1)
            Spacer(minLength: 0)
            if none { Icon(.check).foregroundStyle(Theme.text) }
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s3)
        .frame(minHeight: Theme.Layout.rowMin)
        .contentShape(Rectangle())
    }

    private func row(_ p: Project) -> some View {
        HStack(spacing: Theme.Space.s3) {
            LetterTile(name: p.name, index: host.projects.firstIndex { $0.id == p.id } ?? 0)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(p.name).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                if let path = p.path, !path.isEmpty {
                    Text(Self.short(path)).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).truncationMode(.head)
                }
            }
            .lineLimit(1)
            Spacer(minLength: 0)
            if p.id == selected { Icon(.check).foregroundStyle(Theme.text) }
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s3)
        .frame(minHeight: Theme.Layout.rowMin)
        .contentShape(Rectangle())
    }

    /// "~/code/atlas-web": the owner's home folder says nothing.
    static func short(_ path: String) -> String {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        guard parts.count > 2, parts[0] == "Users" else { return path }
        return "~/" + parts.dropFirst(2).joined(separator: "/")
    }
}

/// A project's first letter on its colour.
struct LetterTile: View {
    let name: String
    let index: Int

    var body: some View {
        Text(name.prefix(1).uppercased())
            .font(Theme.Typeface.title.weight(.heavy))
            .foregroundStyle(Theme.ink)
            .frame(width: Theme.Size.tile, height: Theme.Size.tile)
            .background(Theme.tiles[index % Theme.tiles.count], in: RoundedRectangle(cornerRadius: Theme.Radius.tile, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// An error inline in a sheet, with its dismiss button.
struct InlineError: View {
    let text: String
    let dismiss: (() -> Void)?

    var body: some View {
        InlineNotice(text: text, dismiss: dismiss)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("new-chat-error")
    }
}

/// A picked file that isn't a photo: its kind's icon, name and size, and the host's refusal under
/// it ("Too large — PDFs up to 25 MB").
struct DraftFileChip: View {
    let attachment: DraftAttachment
    let error: String?

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.s2) {
            Icon(IconName(attachment.glyph))
                .foregroundStyle(error == nil ? Theme.textMuted : Theme.status(.danger).fg)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(attachment.name)
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(error ?? DraftStore.size(attachment).map(AttachmentKinds.formatBytes) ?? "")
                    .font(Theme.Typeface.sm)
                    .foregroundStyle(error == nil ? Theme.textMuted : Theme.status(.danger).fg)
                    .lineLimit(2)
            }
            // Room for the remove button over the top-right corner.
            Spacer(minLength: Theme.Space.s6)
        }
        .padding(Theme.Space.s2)
        .frame(width: Theme.Size.fileChip, height: Theme.Size.thumb, alignment: .topLeading)
        .background(Theme.surface2)
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(error == nil ? Color.clear : Theme.status(.danger).border, lineWidth: Theme.hairline))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("new-chat-file-\(attachment.id)")
    }
}

struct DraftThumb: View {
    let attachment: DraftAttachment
    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Icon(.image).foregroundStyle(Theme.textMuted)
            }
        }
        .frame(width: Theme.Size.thumb, height: Theme.Size.thumb)
        .background(Theme.surface2)
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .task(id: attachment.file) {
            let key = "draft:\(attachment.file)"
            if let hit = ImageDownsampler.cached(key) {
                image = hit
                return
            }
            let url = DraftStore.url(attachment)
            let maxPixels = Theme.Size.thumb * max(1, displayScale)
            let decoded = await Task.detached(priority: .userInitiated) {
                ImageDownsampler.downsample(url: url, maxPixelSize: maxPixels)
            }.value
            guard !Task.isCancelled else { return }
            if let decoded {
                ImageDownsampler.store(decoded, for: key)
                image = decoded
            }
        }
    }
}

/// A photo made ready for the host: JPEG, at most 2048 px on its long side, under the host's 3.75 MB
/// image limit (`IMAGE_MAX_BYTES`).
enum PhotoPrep {
    static let maxBytes = 3_932_160
    static let maxSide: CGFloat = 2048

    /// Downsamples raw photo bytes straight to `maxSide` via ImageIO before JPEG encoding so 12MP–48MP
    /// photos never expand into a full uncompressed bitmap in RAM.
    nonisolated static func jpeg(from data: Data) -> Data? {
        guard let image = ImageDownsampler.downsample(data: data, maxPixelSize: maxSide) else { return nil }
        return encode(image)
    }

    nonisolated static func jpeg(_ image: UIImage) -> Data? {
        let side = max(image.size.width, image.size.height)
        let scale = side > maxSide ? maxSide / side : 1
        let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        return encode(resized)
    }

    private nonisolated static func encode(_ image: UIImage) -> Data? {
        for quality in [0.85, 0.7, 0.5, 0.3] {
            if let data = image.jpegData(compressionQuality: quality), data.count <= maxBytes { return data }
        }
        return nil
    }
}

/// The camera (a real phone only; the simulator has none, so the button is hidden there).
struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.delegate = context.coordinator
        return c
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
