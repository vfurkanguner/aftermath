import AftermathDesign
import AftermathKit
import PhotosUI
import SwiftUI

/// A message's "+": photos, files, the camera. What is picked goes to `to`.
struct AttachMenu: View {
    let to: any TakesAttachments
    /// The camera or the file picker covers the screen; it comes back (a cover fires onDisappear).
    @Binding var covered: Bool
    @State private var photos = false
    @State private var files = false
    @State private var camera = false
    @State private var picked: [PhotosPickerItem] = []

    var body: some View {
        Menu {
            item("Photos", .image) { photos = true }.accessibilityIdentifier("new-chat-photos")
            // Any file (PDF, text, code, archives…): the host judges each by its bytes.
            item("Files", .folder) {
                if let path = Self.testPickedFile { to.addFiles([URL(fileURLWithPath: path)]) } else { files = true }
            }
            .accessibilityIdentifier("new-chat-files")
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                item("Camera", .camera) { camera = true }.accessibilityIdentifier("new-chat-camera")
            }
        } label: {
            Icon(.add)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: Theme.Size.touch, height: Theme.Size.touch)
                .contentShape(Rectangle())
        }
        .disabled(!to.canAttachMore)
        .accessibilityLabel("Attach")
        .accessibilityIdentifier("composer-attach")
        .photosPicker(isPresented: $photos, selection: $picked, maxSelectionCount: 5, matching: .images)
        .fileImporter(isPresented: $files, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case let .success(urls) = result { to.addFiles(urls) }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { image in
                let token = to.beginAttachmentWork()
                Task {
                    defer { to.endAttachmentWork() }
                    let jpeg = await Task.detached(priority: .userInitiated) { PhotoPrep.jpeg(image) }.value
                    guard to.isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { return }
                    if let data = jpeg { to.addPhoto(data, name: "Photo.jpg", mime: "image/jpeg") }
                }
            }
            .ignoresSafeArea()
        }
        .onChange(of: camera || files || photos) { _, now in covered = now }
        .onChange(of: picked) { _, items in Task { await take(items) } }
    }

    private func item(_ title: String, _ icon: IconName, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { MenuLabel(title, icon) }
    }

    private func take(_ items: [PhotosPickerItem]) async {
        guard !items.isEmpty else { return }
        let token = to.beginAttachmentWork()
        defer { to.endAttachmentWork() }
        for item in items {
            guard to.isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { break }
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let jpeg = await Task.detached(priority: .userInitiated) { PhotoPrep.jpeg(from: data) }.value
            guard to.isAttachmentWorkCurrent(epoch: token.epoch, hostId: token.hostId) else { break }
            if let jpeg { to.addPhoto(jpeg, name: "Photo.jpg", mime: "image/jpeg") }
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
}

/// The picked photos and files over a message, each with its ×.
struct AttachmentStrip: View {
    let items: [DraftAttachment]
    let failures: [String: String]
    /// They are being sent: nothing is taken out now.
    var locked = false
    let remove: (DraftAttachment) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: Theme.Space.s2) {
                ForEach(items) { a in
                    ZStack(alignment: .topTrailing) {
                        if a.isImage { DraftThumb(attachment: a) } else { DraftFileChip(attachment: a, error: failures[a.id]) }
                        Button { remove(a) } label: {
                            Icon(.close, size: .sm)
                                .foregroundStyle(Theme.text)
                                .padding(Theme.Space.s1)
                                .background(Circle().fill(Theme.bg))
                                .padding(Theme.Space.s1)
                                .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch, alignment: .topTrailing)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(locked)
                        .accessibilityLabel(a.isImage ? "Remove photo" : "Remove \(a.name)")
                        .accessibilityIdentifier("new-chat-remove-\(a.id)")
                    }
                }
            }
        }
        .accessibilityIdentifier("new-chat-photo-strip")
    }
}
