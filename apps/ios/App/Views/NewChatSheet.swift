import AftermathDesign
import AftermathKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// A thread to open after a new chat was started (and the words, when its first message didn't go).
struct OpenedThread: Hashable, Identifiable {
    let hostId: String
    let threadId: String
    var unsent: String?
    var unsentError: String?

    var id: String { "\(hostId)/\(threadId)" }
}

/// The new-chat sheet (spec §12, Calm v2 card 6): one step. The project is a chip above the message
/// (the last used one, else the Mac's first); tapping it opens the project list (Back / Done), which
/// also holds the Mac picker. The message is focused with the keyboard up and Send is the sheen circle
/// inside the field. Photos and any file (the document picker); a compact row of the Mac's choices
/// (model, account, mode, Worktree) with its defaults; Send creates the thread, sends the first message
/// and opens the thread. Errors show inline; the draft is kept as it changes (it survives the
/// background). Before anything is typed, the Aftermath mark asks what Claude should work on.
struct NewChatSheet: View {
    let hosts: [HostModel]
    let onOpen: (OpenedThread) -> Void
    @State private var model: NewChatModel
    @FocusState private var focused: Bool
    @State private var picked: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    @State private var choosingProject = false
    @Environment(\.dismiss) private var dismiss

    init(hosts: [HostModel], host: HostModel, projectId: String?, onOpen: @escaping (OpenedThread) -> Void) {
        self.hosts = hosts
        self.onOpen = onOpen
        _model = State(initialValue: NewChatModel(host: host, projectId: projectId))
    }

    /// The project list shows when asked for, or while there is no project to write in.
    private var showsProjects: Bool { choosingProject || model.draft.projectId == nil }

    var body: some View {
        // A radius-28 sheet on `elevated` with its own bar: Cancel and the title over the message,
        // Back / Project / Done over the project list.
        VStack(spacing: 0) {
            if showsProjects {
                SheetBar("Project", cancelTitle: "Back", cancelIdentifier: "new-chat-project-back", cancel: back) {
                    Button("Done", action: back)
                        .buttonStyle(.secondary)
                        .accessibilityIdentifier("new-chat-project-done")
                }
                projectList
            } else {
                SheetBar("New chat", cancelIdentifier: "new-chat-cancel", cancel: { dismiss() }) {
                    EmptyView()
                }
                compose
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .calmSheet()
        .onAppear {
            model.loadOptions()
            pickDefaultProject()
        }
        .onChange(of: model.host.id) { pickDefaultProject() }
        .onChange(of: model.host.projects.map(\.id)) { pickDefaultProject() }
        // Uploads kept for a Send that only warned go when the sheet does. Not when it is only
        // covered by its own camera (a full-screen cover fires onDisappear too) or the file picker.
        .onDisappear {
            DraftStore.flushPending()
            guard !showCamera, !showFiles else { return }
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
        .onChange(of: picked) { _, items in Task { await take(items) } }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in
                let token = model.beginAttachmentWork()
                Task {
                    defer { model.endAttachmentWork() }
                    let jpeg = await Task.detached(priority: .userInitiated) { PhotoPrep.jpeg(image) }.value
                    guard model.isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { return }
                    if let data = jpeg { model.addPhoto(data, name: "Photo.jpg", mime: "image/jpeg") }
                }
            }
            .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case let .success(urls) = result { model.addFiles(urls) }
        }
        .interactiveDismissDisabled(model.sending)
    }

    /// No project yet (a first chat, or the last one is gone): the Mac's first, so the sheet opens on
    /// the message. With no projects at all the list says so.
    private func pickDefaultProject() {
        guard model.draft.projectId == nil, let first = model.host.projects.first else { return }
        model.draft.projectId = first.id
    }

    /// Back and Done leave the list for the message; with no project to write in there is nothing
    /// to go back to, so the sheet closes.
    private func back() {
        if model.draft.projectId == nil {
            dismiss()
        } else {
            choosingProject = false
        }
    }

    // MARK: the project list

    private var projectList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Layout.sectionGap) {
                if hosts.count > 1 {
                    VStack(alignment: .leading, spacing: Theme.Space.s2) {
                        SectionHeader("Mac")
                        RowGroup(fill: Theme.hover) {
                            HStack(spacing: Theme.Space.s3) {
                                Text("Mac")
                                    .font(Theme.Typeface.rowTitle)
                                    .foregroundStyle(Theme.text)
                                Spacer(minLength: 0)
                                hostPicker
                            }
                            .padding(.horizontal, Theme.Space.s4)
                            .frame(minHeight: Theme.Layout.rowMin)
                        }
                    }
                }
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    SectionHeader("Project")
                    if model.host.projects.isEmpty {
                        RowGroup(fill: Theme.hover) {
                            Text(model.host.isConnected ? "No projects on \(model.host.name)." : model.host.stateText)
                                .font(Theme.Typeface.md)
                                .foregroundStyle(Theme.textSecondary)
                                .padding(Theme.Space.s4)
                        }
                    } else {
                        RowGroup(fill: Theme.hover) {
                            ForEach(Array(model.host.projects.enumerated()), id: \.element.id) { i, p in
                                if i > 0 { RowDivider() }
                                Button {
                                    model.draft.projectId = p.id
                                    choosingProject = false
                                } label: {
                                    ListRow(icon: .folder, title: p.name, titleLines: 1) {
                                        if p.id == model.draft.projectId {
                                            Icon(.check, size: .sm).foregroundStyle(Theme.text)
                                        } else {
                                            Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(p.id == model.draft.projectId ? .isSelected : [])
                                .accessibilityIdentifier("new-chat-project-\(p.id)")
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.top, Theme.Space.s4)
            .padding(.bottom, Theme.Space.s4)
        }
    }

    private var hostPicker: some View {
        Picker("Mac", selection: Binding(get: { model.host.id }, set: { id in
            if let h = hosts.first(where: { $0.id == id }) { model.switchHost(h) }
        })) {
            ForEach(hosts.filter(\.offersNewChat)) { h in Text(h.name).tag(h.id) }
        }
        .labelsHidden()
        .tint(Theme.textSecondary)
        .accessibilityIdentifier("new-chat-host")
    }

    // MARK: the message

    private var compose: some View {
        @Bindable var model = model
        return ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s4) {
                Button {
                    choosingProject = true
                } label: {
                    ProjectChip(name: projectName)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Project, \(projectName)")
                .accessibilityHint("Choose another project")
                .accessibilityIdentifier("new-chat-project")

                messageField

                if !model.draft.attachments.isEmpty { attachmentStrip }

                HStack(spacing: Theme.Space.s1) {
                    PhotosPicker(selection: $picked, maxSelectionCount: 5, matching: .images) {
                        Icon(.addImage, size: .lg)
                            .foregroundStyle(Theme.textSecondary)
                            .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                    }
                    .accessibilityLabel("Add photos")
                    .accessibilityIdentifier("new-chat-photos")
                    .disabled(!model.canAttachMore)
                    // Any file (PDF, text, code, archives…): the host judges each by its bytes.
                    IconButton(.attach, label: "Attach files", size: .lg) {
                        if let path = Self.testPickedFile { model.addFiles([URL(fileURLWithPath: path)]) } else { showFiles = true }
                    }
                        .disabled(!model.canAttachMore)
                        .accessibilityIdentifier("new-chat-files")
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        IconButton(.camera, label: "Take a photo", size: .lg) { showCamera = true }
                            .accessibilityIdentifier("new-chat-camera")
                    }
                    Spacer()
                }

                ChoiceRow(loader: model.options, choice: model.choice, modes: ChatMode.allCases, showsWorktree: true) { update in
                    model.setChoice(update)
                }

                if let status = model.status {
                    HStack(spacing: Theme.Space.s1_5) {
                        Spinner(tone: .running)
                        Text(status)
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textMuted)
                }
                if let notice = model.secretNotice {
                    InlineNotice(text: notice)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("new-chat-secret-warning")
                }
                if let error = model.error ?? (model.host.isConnected ? nil : model.host.stateText) {
                    InlineError(text: error) { model.clearError() }
                }

                if model.draft.text.isEmpty, model.draft.attachments.isEmpty {
                    NewChatStart()
                        .padding(.top, Theme.Space.s8)
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.top, Theme.Space.s1_5)
            .padding(.bottom, Theme.Space.s4)
        }
        .scrollDismissesKeyboard(.interactively)
        .task {
            // The keyboard up at once (spec §12); the system dictation key is the voice input.
            try? await Task.sleep(for: .milliseconds(300))
            focused = true
        }
    }

    /// The message in a `hover` field with Send, the sheen circle, at its bottom right.
    private var messageField: some View {
        @Bindable var model = model
        return VStack(alignment: .trailing, spacing: 0) {
            TextField("Message", text: $model.draft.text, axis: .vertical)
                .font(Theme.Typeface.body)
                .foregroundStyle(Theme.text)
                .lineLimit(3 ... 14)
                .focused($focused)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("new-chat-input")
            SendCircle(working: model.sending, enabled: model.canSend) {
                Task { await send() }
            }
            .accessibilityIdentifier("new-chat-send")
        }
        .padding(.leading, Theme.Space.s4)
        .padding(.trailing, Theme.Space.s2)
        .padding(.top, Theme.Space.s3)
        .padding(.bottom, Theme.Space.s1)
        .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
    }

    private var projectName: String {
        model.host.projects.first { $0.id == model.draft.projectId }?.name ?? "Project"
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: Theme.Space.s2) {
                ForEach(model.draft.attachments) { a in
                    ZStack(alignment: .topTrailing) {
                        if a.isImage {
                            DraftThumb(attachment: a)
                        } else {
                            DraftFileChip(attachment: a, error: model.failures[a.id])
                        }
                        // Calm: a small canvas-dark disc with its ×, over the tile's corner.
                        Button { model.remove(a) } label: {
                            Icon(.close, size: .sm)
                                .foregroundStyle(Theme.text)
                                .padding(Theme.Space.s1)
                                .background(Circle().fill(Theme.bg))
                                .padding(Theme.Space.s1)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(a.isImage ? "Remove photo" : "Remove \(a.name)")
                        .accessibilityIdentifier("new-chat-remove-\(a.id)")
                    }
                }
            }
        }
        .accessibilityIdentifier("new-chat-photo-strip")
    }

    // MARK: actions

    private func take(_ items: [PhotosPickerItem]) async {
        guard !items.isEmpty else { return }
        let token = model.beginAttachmentWork()
        defer { model.endAttachmentWork() }
        for item in items {
            guard model.isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { break }
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let jpeg = await Task.detached(priority: .userInitiated) { PhotoPrep.jpeg(from: data) }.value
            guard model.isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { break }
            if let jpeg {
                model.addPhoto(jpeg, name: "Photo.jpg", mime: "image/jpeg")
            }
        }
        picked = []
    }

    /// Debug builds only (the e2e rig in `e2e/ios`): `-AftermathTestPickFile <path>` stands in for the
    /// document picker, which runs out of process where a UI test can't pick a file. Compiled out of
    /// Release.
    static var testPickedFile: String? {
        #if DEBUG
        guard let path = UserDefaults.standard.string(forKey: "AftermathTestPickFile"), !path.isEmpty else { return nil }
        return path
        #else
        return nil
        #endif
    }

    private func send() async {
        guard let out = await model.send() else { return }
        dismiss()
        onOpen(OpenedThread(hostId: model.host.id, threadId: out.threadId, unsent: out.unsent, unsentError: out.unsentError))
    }
}

/// The compact options row: model, account, mode and (for a chat) Worktree, each a plain filled menu
/// chip with the host's choices (never a hard-coded list).
struct ChoiceRow: View {
    let loader: ChatOptionsLoader
    let choice: ChatChoice?
    let modes: [ChatMode]
    let showsWorktree: Bool
    let set: ((inout ChatChoice) -> Void) -> Void

    var body: some View {
        if let options = loader.options, let choice {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Theme.Space.s2) {
                    if options.agents.count > 1 {
                        Menu {
                            Picker("Agent", selection: Binding(get: { choice.agent }, set: { a in set { $0.agent = a; $0.model = options.agent(a)?.models.first?.id ?? $0.model; $0.accountId = nil } })) {
                                ForEach(options.agents) { Text($0.label).tag($0.id) }
                            }
                        } label: { Chip(text: options.agent(choice.agent)?.label ?? choice.agent) }
                            .accessibilityIdentifier("choice-agent")
                    }
                    Menu {
                        Picker("Model", selection: Binding(get: { choice.model }, set: { m in set { $0.model = m } })) {
                            ForEach(options.agent(choice.agent)?.models ?? []) { Text($0.label).tag($0.id) }
                        }
                    } label: {
                        Chip(text: options.agent(choice.agent)?.models.first { $0.id == choice.model }?.label ?? choice.model)
                    }
                    .accessibilityIdentifier("choice-model")
                    let accounts = options.accounts(of: choice.agent)
                    if !accounts.isEmpty {
                        Menu {
                            Picker("Account", selection: Binding(get: { choice.accountId ?? "" }, set: { a in set { $0.accountId = a } })) {
                                ForEach(accounts) { a in
                                    Text(a.label + (a.isDefault ? " (default)" : "") + (a.needsLogin ? " · needs login" : "")).tag(a.id)
                                }
                            }
                        } label: {
                            Chip(text: options.account(for: choice)?.label ?? "Account", warn: options.account(for: choice)?.needsLogin == true)
                        }
                        .accessibilityIdentifier("choice-account")
                    }
                    Menu {
                        Picker("Mode", selection: Binding(get: { choice.mode }, set: { m in set { $0.mode = m } })) {
                            ForEach(modes) { Text($0.label).tag($0) }
                        }
                    } label: { Chip(text: choice.mode.label) }
                        .accessibilityIdentifier("choice-mode")
                    if showsWorktree {
                        Button { set { $0.worktree.toggle() } } label: {
                            Chip(text: "Worktree", on: choice.worktree)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(choice.worktree ? .isSelected : [])
                        .accessibilityValue(choice.worktree ? "On" : "Off")
                        .accessibilityIdentifier("choice-worktree")
                    }
                }
            }
        } else if let error = loader.error {
            InlineError(text: error, dismiss: nil)
        } else {
            HStack(spacing: Theme.Space.s2) {
                Spinner(tone: .running)
                Text("Reading the Mac's options…").font(Theme.Typeface.base).foregroundStyle(Theme.textMuted)
            }
        }
    }
}

/// A sheet's bar (Calm redesign 6): Cancel as a secondary pill, the title (17/600) in the middle and
/// the confirm action as the primary pill (the `hover` pill while it can't act). At large Dynamic
/// Type sizes the title moves under the two pills instead of clipping.
struct SheetBar<Confirm: View>: View {
    let title: String
    var cancelTitle = "Cancel"
    let cancelIdentifier: String
    let cancel: () -> Void
    let confirm: Confirm

    init(_ title: String, cancelTitle: String = "Cancel", cancelIdentifier: String, cancel: @escaping () -> Void, @ViewBuilder confirm: () -> Confirm) {
        self.title = title
        self.cancelTitle = cancelTitle
        self.cancelIdentifier = cancelIdentifier
        self.cancel = cancel
        self.confirm = confirm()
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Theme.Space.s2) {
                cancelButton.frame(maxWidth: .infinity, alignment: .leading)
                titleText.fixedSize()
                confirm.frame(maxWidth: .infinity, alignment: .trailing)
            }
            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                HStack(spacing: Theme.Space.s2) {
                    cancelButton
                    Spacer(minLength: 0)
                    confirm
                }
                titleText.frame(maxWidth: .infinity)
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.top, Theme.Space.s5)
        .padding(.bottom, Theme.Space.s1_5)
    }

    private var cancelButton: some View {
        Button(cancelTitle, action: cancel)
            .buttonStyle(.secondary)
            .accessibilityIdentifier(cancelIdentifier)
    }

    private var titleText: some View {
        Text(title)
            .font(Theme.Typeface.title.weight(.semibold))
            .foregroundStyle(Theme.text)
            .multilineTextAlignment(.center)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A sheet's confirm pill: its words, or a spinner while it works.
struct SheetConfirm: View {
    let title: String
    let working: Bool
    let enabled: Bool
    let identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if working { Spinner(tone: .running) } else { Text(title) }
        }
        .buttonStyle(.primary)
        .disabled(!enabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// A Calm sheet (Calm redesign 6): the `elevated` surface with radius 28 corners and its grabber.
struct CalmSheet: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background(Theme.elevated.ignoresSafeArea())
            .presentationBackground(Theme.elevated)
            .presentationCornerRadius(Theme.Radius.sheet)
            .presentationDragIndicator(.visible)
    }
}

extension View {
    func calmSheet() -> some View { modifier(CalmSheet()) }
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

extension ChatMode {
    /// The mode's icon (the desktop's: Auto a bolt, Ask a hand, Plan a clipboard).
    var icon: IconName {
        switch self {
        case .auto: return .auto
        case .ask: return .ask
        case .plan: return .plan
        }
    }
}
