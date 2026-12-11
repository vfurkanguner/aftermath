import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// The app's media loader: one disk cache (`Caches/files`) for every host.
enum Media {
    static let loader = MediaLoader(cache: FileCache.app())
}

/// An image attachment (spec §7.4): granted by the host, fetched signed, cached on disk by cap.
/// Retried when the host connects again.
struct AttachmentImage: View {
    let attachment: AttachmentRef
    @Environment(HostModel.self) private var host
    @State private var image: UIImage?
    @State private var failed: String?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: Theme.Size.attachment, maxHeight: Theme.Size.attachment)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
                    .accessibilityLabel(attachment.name)
            } else if let failed {
                HStack(spacing: Theme.Space.s1) {
                    Icon(.image, size: .sm)
                    Text(attachment.name)
                }
                .font(Theme.Typeface.sm)
                .foregroundStyle(Theme.textMuted)
                .help(failed)
            } else {
                RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
                    .fill(Theme.surface2)
                    .frame(width: Theme.Size.attachmentPlaceholder.width, height: Theme.Size.attachmentPlaceholder.height)
                    .overlay(Spinner())
            }
        }
        .accessibilityIdentifier("attachment-\(attachment.id)")
        .task(id: host.isConnected) { await load() }
    }

    func load() async {
        guard image == nil, host.isConnected else { return }
        do {
            let data = try await Media.loader.attachment(attachment.id, on: host.connection)
            if let img = UIImage(data: data) { image = img; failed = nil } else { failed = "Not an image" }
        } catch {
            failed = ThreadModel.words(error)
        }
    }
}

/// A sent attachment that isn't an image (a video, PDF, text or other file, or a kind added later):
/// its kind's icon, name and size. The file stays on the Mac.
struct AttachmentFileRow: View {
    let attachment: AttachmentRef

    var body: some View {
        HStack(spacing: Theme.Space.s1_5) {
            Icon(IconName(AttachmentKinds.glyph(kind: attachment.kind, name: attachment.name)), size: .sm)
            Text(attachment.name)
                .lineLimit(1)
                .truncationMode(.middle)
            if let size = attachment.size {
                Text(AttachmentKinds.formatBytes(size))
            }
        }
        .font(Theme.Typeface.sm)
        .foregroundStyle(Theme.textMuted)
        .padding(.horizontal, Theme.Space.s2)
        .padding(.vertical, Theme.Space.s1)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("attachment-\(attachment.id)")
    }
}

extension IconName {
    /// The icon for a file's kind (`AttachmentKinds.glyph`).
    init(_ glyph: FileGlyph) {
        switch glyph {
        case .file: self = .file
        case .fileText: self = .fileText
        case .fileCode: self = .fileCode
        case .fileData: self = .fileData
        case .fileImage: self = .fileImage
        case .fileVideo: self = .fileVideo
        case .filePdf: self = .filePdf
        case .fileZip: self = .fileZip
        }
    }
}

extension DraftAttachment {
    var glyph: FileGlyph { AttachmentKinds.glyph(kind: kind, name: name) }
}
