import AftermathKit
import PhotosUI
import SwiftUI

/// A thread to open after a new chat was started (and the words, when its first message didn't go).
struct OpenedThread: Hashable, Identifiable {
    let hostId: String
    let threadId: String
    var unsent: String?
    var unsentError: String?

    var id: String { "\(hostId)/\(threadId)" }
}

/// The compose button (`square.and.pencil`) that opens a new chat (spec §12). Hidden when no host
/// offers it (contract < 1.2).
struct NewChatButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("New chat", systemImage: "square.and.pencil")
        }
        .accessibilityIdentifier("new-chat-button")
    }
}

/// The new-chat sheet (spec §12): the message first, focused with the keyboard up; photos; a compact
/// row of the Mac's choices (model, account, mode, Worktree) with its defaults; Send creates the
/// thread, sends the first message and opens the thread. Asks for the project first when it has
/// none. Errors show inline; the draft is kept as it changes (it survives the background).
struct NewChatSheet: View {
    let hosts: [HostModel]
    let onOpen: (OpenedThread) -> Void
    @State private var model: NewChatModel
    @FocusState private var focused: Bool
    @State private var picked: [PhotosPickerItem] = []
    @State private var showCamera = false
    @Environment(\.dismiss) private var dismiss

    init(hosts: [HostModel], host: HostModel, projectId: String?, onOpen: @escaping (OpenedThread) -> Void) {
        self.hosts = hosts
        self.onOpen = onOpen
        _model = State(initialValue: NewChatModel(host: host, projectId: projectId))
    }

    var body: some View {
        NavigationStack {
            Group {
                if model.draft.projectId == nil {
                    projectList
                } else {
                    compose
                }
            }
            .navigationTitle("New chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .accessibilityIdentifier("new-chat-cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await send() }
                    } label: {
                        if model.sending { ProgressView() } else { Text("Send").bold() }
                    }
                    .disabled(!model.canSend)
                    .accessibilityIdentifier("new-chat-send")
                }
            }
        }
        .onAppear { model.loadOptions() }
        // Opened offline: the options are read once the host is back.
        .onChange(of: model.host.isConnected) { _, connected in
            if connected, model.options.options == nil { model.loadOptions() }
        }
        .onChange(of: picked) { _, items in Task { await take(items) } }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in
                if let data = PhotoPrep.jpeg(image) { model.addPhoto(data, name: "Photo.jpg", mime: "image/jpeg") }
            }
            .ignoresSafeArea()
        }
        .interactiveDismissDisabled(model.sending)
    }

    // MARK: step 1: the project

    private var projectList: some View {
        List {
            if hosts.count > 1 {
                Section("Mac") { hostPicker }
            }
            Section("Project") {
                if model.host.projects.isEmpty {
                    Text(model.host.isConnected ? "No projects on \(model.host.name)." : model.host.stateText)
                        .foregroundStyle(.secondary)
                }
                ForEach(model.host.projects) { p in
                    Button {
                        model.draft.projectId = p.id
                    } label: {
                        Label(p.name, systemImage: "folder")
                    }
                    .accessibilityIdentifier("new-chat-project-\(p.id)")
                }
            }
        }
    }

    private var hostPicker: some View {
        Picker("Mac", selection: Binding(get: { model.host.id }, set: { id in
            if let h = hosts.first(where: { $0.id == id }) { model.switchHost(h) }
        })) {
            ForEach(hosts.filter(\.offersNewChat)) { h in Text(h.name).tag(h.id) }
        }
        .accessibilityIdentifier("new-chat-host")
    }

    // MARK: step 2: the message

    private var compose: some View {
        @Bindable var model = model
        return ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Button {
                    model.draft.projectId = nil
                } label: {
                    Label(projectName, systemImage: "folder")
                        .font(.subheadline)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("new-chat-project")

                TextField("Message", text: $model.draft.text, axis: .vertical)
                    .lineLimit(4 ... 14)
                    .focused($focused)
                    .padding(12)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                    .accessibilityIdentifier("new-chat-input")

                if !model.draft.attachments.isEmpty { photoStrip }

                HStack(spacing: 14) {
                    PhotosPicker(selection: $picked, maxSelectionCount: 5, matching: .images) {
                        Image(systemName: "photo.on.rectangle")
                    }
                    .accessibilityLabel("Add photos")
                    .accessibilityIdentifier("new-chat-photos")
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button { showCamera = true } label: { Image(systemName: "camera") }
                            .accessibilityLabel("Take a photo")
                            .accessibilityIdentifier("new-chat-camera")
                    }
                    Spacer()
                }
                .font(.title3)

                ChoiceRow(loader: model.options, choice: model.choice, modes: ChatMode.allCases, showsWorktree: true) { update in
                    model.setChoice(update)
                }

                if let status = model.status {
                    Label(status, systemImage: "arrow.up.circle").font(.footnote).foregroundStyle(.secondary)
                }
                if let error = model.error ?? (model.host.isConnected ? nil : model.host.stateText) {
                    InlineError(text: error) { model.clearError() }
                }
            }
            .padding()
        }
        .scrollDismissesKeyboard(.interactively)
        .task {
            // The keyboard up at once (spec §12); the system dictation key is the voice input.
            try? await Task.sleep(for: .milliseconds(300))
            focused = true
        }
    }

    private var projectName: String {
        model.host.projects.first { $0.id == model.draft.projectId }?.name ?? "Project"
    }

    private var photoStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.draft.attachments) { a in
                    ZStack(alignment: .topTrailing) {
                        DraftThumb(attachment: a)
                        Button { model.removePhoto(a) } label: {
                            Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                        }
                        .padding(4)
                        .accessibilityLabel("Remove photo")
                    }
                }
            }
        }
        .accessibilityIdentifier("new-chat-photo-strip")
    }

    // MARK: actions

    private func take(_ items: [PhotosPickerItem]) async {
        guard !items.isEmpty else { return }
        for item in items {
            if let data = try? await item.loadTransferable(type: Data.self), let image = UIImage(data: data), let jpeg = PhotoPrep.jpeg(image) {
                model.addPhoto(jpeg, name: "Photo.jpg", mime: "image/jpeg")
            }
        }
        picked = []
    }

    private func send() async {
        guard let out = await model.send() else { return }
        dismiss()
        onOpen(OpenedThread(hostId: model.host.id, threadId: out.threadId, unsent: out.unsent, unsentError: out.unsentError))
    }
}

/// The compact options row: model, account, mode and (for a chat) Worktree, each a menu chip, with
/// the host's choices (never a hard-coded list).
struct ChoiceRow: View {
    let loader: ChatOptionsLoader
    let choice: ChatChoice?
    let modes: [ChatMode]
    let showsWorktree: Bool
    let set: ((inout ChatChoice) -> Void) -> Void

    var body: some View {
        if let options = loader.options, let choice {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if options.agents.count > 1 {
                        Menu {
                            Picker("Agent", selection: Binding(get: { choice.agent }, set: { a in set { $0.agent = a; $0.model = options.agent(a)?.models.first?.id ?? $0.model; $0.accountId = nil } })) {
                                ForEach(options.agents) { Text($0.label).tag($0.id) }
                            }
                        } label: { Chip(text: options.agent(choice.agent)?.label ?? choice.agent, icon: "cpu") }
                            .accessibilityIdentifier("choice-agent")
                    }
                    Menu {
                        Picker("Model", selection: Binding(get: { choice.model }, set: { m in set { $0.model = m } })) {
                            ForEach(options.agent(choice.agent)?.models ?? []) { Text($0.label).tag($0.id) }
                        }
                    } label: {
                        Chip(text: options.agent(choice.agent)?.models.first { $0.id == choice.model }?.label ?? choice.model, icon: "sparkles")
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
                            Chip(text: options.account(for: choice)?.label ?? "Account", icon: "person.crop.circle", warn: options.account(for: choice)?.needsLogin == true)
                        }
                        .accessibilityIdentifier("choice-account")
                    }
                    Menu {
                        Picker("Mode", selection: Binding(get: { choice.mode }, set: { m in set { $0.mode = m } })) {
                            ForEach(modes) { Text($0.label).tag($0) }
                        }
                    } label: { Chip(text: choice.mode.label, icon: "hand.raised") }
                        .accessibilityIdentifier("choice-mode")
                    if showsWorktree {
                        Button { set { $0.worktree.toggle() } } label: {
                            Chip(text: "Worktree", icon: "arrow.triangle.branch", on: choice.worktree)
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
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Reading the Mac's options…").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

struct Chip: View {
    let text: String
    let icon: String
    var on = false
    var warn = false

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
            Text(text).lineLimit(1)
            if warn { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
        }
        .font(.footnote)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .foregroundStyle(on ? Color.white : Color.primary)
        .background(Capsule().fill(on ? Color.accentColor : Color(.secondarySystemFill)))
    }
}

struct InlineError: View {
    let text: String
    let dismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .top) {
            Label(text, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.orange)
            Spacer()
            if let dismiss {
                Button(action: dismiss) { Image(systemName: "xmark") }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("new-chat-error")
    }
}

struct DraftThumb: View {
    let attachment: DraftAttachment

    var body: some View {
        Group {
            if let data = DraftStore.data(attachment), let image = UIImage(data: data) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Image(systemName: "photo").foregroundStyle(.secondary)
            }
        }
        .frame(width: 72, height: 72)
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }
}

/// A photo made ready for the host: JPEG, at most 2048 px on its long side, under the host's 3.75 MB
/// image limit (`IMAGE_MAX_BYTES`).
enum PhotoPrep {
    static let maxBytes = 3_932_160
    static let maxSide: CGFloat = 2048

    static func jpeg(_ image: UIImage) -> Data? {
        let side = max(image.size.width, image.size.height)
        let scale = side > maxSide ? maxSide / side : 1
        let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        for quality in [0.85, 0.7, 0.5, 0.3] {
            if let data = resized.jpegData(compressionQuality: quality), data.count <= maxBytes { return data }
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
