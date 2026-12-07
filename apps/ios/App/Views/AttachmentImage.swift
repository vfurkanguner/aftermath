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
                    .frame(maxWidth: 240, maxHeight: 240)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .accessibilityLabel(attachment.name)
            } else if let failed {
                Label(attachment.name, systemImage: "photo")
                    .font(.caption).foregroundStyle(.secondary)
                    .help(failed)
            } else {
                RoundedRectangle(cornerRadius: 12)
                    .fill(Color(.secondarySystemBackground))
                    .frame(width: 160, height: 120)
                    .overlay(ProgressView())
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
