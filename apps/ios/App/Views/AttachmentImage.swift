import AftermathDesign
import AftermathKit
import ImageIO
import SwiftUI
import UIKit

/// The app's media loader: one disk cache (`Caches/files`) for every host.
enum Media {
    static let loader = MediaLoader(cache: FileCache.app())
}

/// Off-main ImageIO downsampler + bounded in-memory thumbnail cache so 12MP–48MP photos decode
/// straight to display pixels instead of allocating full RGBA bitmaps on the main thread.
enum ImageDownsampler {
    @MainActor
    private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 120
        c.totalCostLimit = 32 * 1024 * 1024
        return c
    }()

    @MainActor
    static func cached(_ key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    @MainActor
    static func store(_ image: UIImage, for key: String) {
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        cache.setObject(image, forKey: key as NSString, cost: max(1, cost))
    }

    nonisolated static func downsample(data: Data, maxPixelSize: CGFloat) -> UIImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return UIImage(data: data)
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, Int(maxPixelSize.rounded(.up))),
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return UIImage(data: data)
        }
        return UIImage(cgImage: cg)
    }

    nonisolated static func downsample(url: URL, maxPixelSize: CGFloat) -> UIImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, Int(maxPixelSize.rounded(.up))),
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        return UIImage(cgImage: cg)
    }
}

/// An image attachment (spec §7.4): granted by the host, fetched signed, cached on disk by cap.
/// Retried when the host connects again.
struct AttachmentImage: View {
    let attachment: AttachmentRef
    @Environment(HostModel.self) private var host
    @Environment(\.displayScale) private var displayScale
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
        guard image == nil else { return }
        let cacheKey = "att:\(attachment.id)"
        if let hit = ImageDownsampler.cached(cacheKey) {
            image = hit
            failed = nil
            return
        }
        guard host.isConnected else { return }
        let maxPixels = Theme.Size.attachment * max(1, displayScale)
        do {
            let data = try await Media.loader.attachment(attachment.id, on: host.connection)
            guard !Task.isCancelled else { return }
            let decoded = await Task.detached(priority: .userInitiated) {
                ImageDownsampler.downsample(data: data, maxPixelSize: maxPixels)
            }.value
            guard !Task.isCancelled else { return }
            if let img = decoded {
                ImageDownsampler.store(img, for: cacheKey)
                image = img
                failed = nil
            } else {
                failed = "Not an image"
            }
        } catch {
            if error is CancellationError || Task.isCancelled { return }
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
