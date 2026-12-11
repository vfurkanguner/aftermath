import Foundation
import UniformTypeIdentifiers

// Any file attaches (owner request 2026-12-10; the desktop's `attachment-kind.ts` and contracts
// `media.ts`): the server judges each upload by its bytes as `image`, `video`, `pdf`, `text` or
// `file`, caps each kind (PDFs and other files from Settings › Attachments) and, for a text file it
// will inline, reports secrets it found so the composer warns before sending. `AttachmentRef.kind`
// stays a plain string here: a kind added later still decodes.

/// The file icon an attachment draws (the desktop's `fileIconOf`); the app maps it to an `IconName`.
public enum FileGlyph: String, Equatable, Sendable {
    case file, fileText, fileCode, fileData, fileImage, fileVideo, filePdf, fileZip
}

public enum AttachmentKinds {
    /// `MEDIA_TYPES`: the only images and videos the server takes as media.
    static let mediaMimes: [String: String] = [
        "image/png": "image", "image/jpeg": "image", "image/gif": "image", "image/webp": "image",
        "video/mp4": "video", "video/webm": "video",
    ]

    static let textMimes: Set<String> = [
        "application/json", "application/ld+json", "application/xml", "application/javascript",
        "application/x-javascript", "application/typescript", "application/x-sh", "application/x-yaml",
        "application/yaml", "application/toml", "application/sql", "application/graphql", "application/x-ndjson",
    ]

    /// `TEXT_EXTENSIONS`: extensions that name a text file, with the fence language for each.
    static let textExtensions: [String: String] = [
        "txt": "", "text": "", "log": "", "md": "markdown", "markdown": "markdown", "mdx": "mdx", "rst": "rst", "adoc": "asciidoc",
        "json": "json", "jsonc": "jsonc", "json5": "json5", "ndjson": "json", "jsonl": "json", "geojson": "json",
        "csv": "csv", "tsv": "tsv", "yaml": "yaml", "yml": "yaml", "toml": "toml", "ini": "ini", "cfg": "ini", "conf": "",
        "env": "dotenv", "properties": "properties", "xml": "xml", "plist": "xml", "svg": "svg", "html": "html", "htm": "html",
        "css": "css", "scss": "scss", "sass": "sass", "less": "less",
        "js": "javascript", "mjs": "javascript", "cjs": "javascript", "jsx": "jsx", "ts": "typescript", "mts": "typescript",
        "cts": "typescript", "tsx": "tsx", "vue": "vue", "svelte": "svelte", "astro": "astro",
        "py": "python", "pyi": "python", "rb": "ruby", "php": "php", "pl": "perl", "lua": "lua", "r": "r", "jl": "julia",
        "go": "go", "rs": "rust", "swift": "swift", "kt": "kotlin", "kts": "kotlin", "java": "java", "scala": "scala",
        "groovy": "groovy", "gradle": "groovy", "c": "c", "h": "c", "cc": "cpp", "cpp": "cpp", "cxx": "cpp", "hpp": "cpp",
        "hh": "cpp", "m": "objectivec", "mm": "objectivec", "cs": "csharp", "fs": "fsharp", "dart": "dart", "ex": "elixir",
        "exs": "elixir", "erl": "erlang", "hs": "haskell", "ml": "ocaml", "clj": "clojure", "zig": "zig", "nim": "nim",
        "sh": "bash", "bash": "bash", "zsh": "zsh", "fish": "fish", "ps1": "powershell", "bat": "batch",
        "sql": "sql", "graphql": "graphql", "gql": "graphql", "proto": "protobuf", "prisma": "prisma", "tf": "hcl", "hcl": "hcl",
        "dockerfile": "dockerfile", "makefile": "makefile", "cmake": "cmake", "diff": "diff", "patch": "diff",
        "tex": "latex", "bib": "bibtex", "srt": "srt", "vtt": "vtt", "ics": "", "gitignore": "", "lock": "",
    ]

    /// `TEXT_NAMES`: whole file names that are text.
    static let textNames: [String: String] = [
        "dockerfile": "dockerfile", "makefile": "makefile", "gemfile": "ruby", "rakefile": "ruby", "procfile": "",
        "license": "", "readme": "", "changelog": "", ".gitignore": "", ".env": "dotenv", ".editorconfig": "ini",
    ]

    static let archiveExtensions: Set<String> = ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "jar", "dmg", "pkg"]
    static let dataLanguages: Set<String> = ["json", "jsonc", "json5", "csv", "tsv", "yaml", "toml", "xml"]
    static let proseLanguages: Set<String> = ["", "markdown", "mdx", "rst", "asciidoc", "ini", "dotenv", "properties"]

    static func extensionOf(_ name: String) -> String {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex, name.index(after: dot) != name.endIndex else { return "" }
        return name[name.index(after: dot)...].lowercased()
    }

    /// The fence language a text file's name says (`textLanguageOf`); nil when the name isn't a text file's.
    static func textLanguage(_ name: String) -> String? {
        textNames[name.lowercased()] ?? textExtensions[extensionOf(name)]
    }

    /// The kind a file is declared as before its bytes are seen (`declaredKindOf`); the server
    /// judges again at commit.
    public static func declared(mime: String, name: String) -> String {
        if let media = mediaMimes[mime] { return media }
        if mime == "application/pdf" || extensionOf(name) == "pdf" { return "pdf" }
        if mime.hasPrefix("text/") || textMimes.contains(mime) || textLanguage(name) != nil { return "text" }
        return "file"
    }

    /// A picked file's mime by its name (`application/octet-stream` when nothing fits): the
    /// server sniffs the bytes anyway.
    public static func mime(forName name: String) -> String {
        let ext = (name as NSString).pathExtension
        return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
    }

    /// The file icon for an attachment: by kind, and for text and other files by the name.
    public static func glyph(kind: String?, name: String) -> FileGlyph {
        switch kind {
        case "image": return .fileImage
        case "video": return .fileVideo
        case "pdf": return .filePdf
        case "text":
            let language = textLanguage(name) ?? ""
            if dataLanguages.contains(language) { return .fileData }
            return proseLanguages.contains(language) ? .fileText : .fileCode
        default:
            return archiveExtensions.contains(extensionOf(name)) ? .fileZip : .file
        }
    }

    /// A kind's noun in copy ("PDFs up to 25 MB").
    public static func noun(_ kind: String?) -> String {
        switch kind {
        case "image": return "images"
        case "video": return "videos"
        case "pdf": return "PDFs"
        case "text": return "text files"
        default: return "files"
        }
    }

    /// `12 B`, `3.4 KB`, `25 MB` (one decimal under 10), as the desktop shows sizes.
    public static func formatBytes(_ bytes: Int) -> String {
        let kb = 1024.0, mb = kb * kb
        let b = Double(bytes)
        if bytes < 1024 { return "\(bytes) B" }
        let (value, unit) = b < mb ? (b / kb, "KB") : (b / mb, "MB")
        if value < 10 {
            let r = (value * 10).rounded() / 10
            return r == r.rounded() ? "\(Int(r)) \(unit)" : String(format: "%.1f %@", r, unit)
        }
        return "\(Int(value.rounded())) \(unit)"
    }

    /// The copy for a refused upload (the desktop's `rejectionCopy`): a size refusal names the cap.
    public static func rejectionWords(reason: String, kind: String?, maxBytes: Int?) -> String {
        switch reason {
        case "too-large":
            if kind == "video" { return "Too large — videos up to 100 MB" }
            if kind == "image" { return "Too large — images up to 3.75 MB" }
            guard let maxBytes else { return "Too large" }
            return "Too large — \(noun(kind)) up to \(formatBytes(maxBytes))"
        case "unsupported-type": return "This file's type isn't supported"
        case "type-mismatch": return "The file's content does not match its type"
        case "too-many": return "Too many uploads in progress"
        case "already-sent": return "Already sent; remove it"
        default: return "Upload failed"
        }
    }

    /// The warning before a text file with secrets is sent (the desktop's `secretWarning`).
    public static func secretWarning(name: String, secrets: [AttachmentSecretHit]) -> String {
        "\(name) looks like it holds a secret (\(secrets.map { "\($0.kind) \($0.masked)" }.joined(separator: ", ")))"
    }
}

/// One secret the host's scanner found in a text file it will inline: its kind and a masked form only.
public struct AttachmentSecretHit: Codable, Equatable, Sendable {
    public let kind: String
    public let masked: String

    public init(kind: String, masked: String) {
        self.kind = kind
        self.masked = masked
    }
}

/// What `CommitAttachment` answered: the id that goes with `SendMessage`, the kind the host judged
/// by the bytes, and the secrets of a text file it will inline (empty for anything else).
public struct CommittedAttachment: Equatable, Sendable {
    public let id: String
    public let kind: String?
    public let size: Int?
    public let secrets: [AttachmentSecretHit]

    public init(id: String, kind: String? = nil, size: Int? = nil, secrets: [AttachmentSecretHit] = []) {
        self.id = id
        self.kind = kind
        self.size = size
        self.secrets = secrets
    }

    /// The commit's `AttachmentRef`; the begun id stands in when the answer doesn't carry one.
    init(_ value: JSONValue?, fallbackId: String) {
        id = value?["id"]?.stringValue ?? fallbackId
        kind = value?["kind"]?.stringValue
        size = value?["size"]?.numberValue.map { Int($0) }
        let hits = (try? value?["secrets"]?.decode([JSONValue].self)) ?? []
        secrets = hits.compactMap { try? $0.decode(AttachmentSecretHit.self) }
    }
}

/// An `AttachmentRejected` failure, read: why, the kind the host judged, and the cap passed.
public struct AttachmentRejection: Equatable, Sendable {
    public let reason: String
    public let kind: String?
    public let maxBytes: Int?

    public init?(_ error: Error) {
        guard case let .fail(tag, value)? = error as? RpcFailure, tag == "AttachmentRejected" else { return nil }
        reason = value["reason"]?.stringValue ?? "unknown"
        kind = value["kind"]?.stringValue
        maxBytes = value["maxBytes"]?.numberValue.map { Int($0) }
    }

    public var words: String { AttachmentKinds.rejectionWords(reason: reason, kind: kind, maxBytes: maxBytes) }
}

/// A picked document kept as the draft's own copy.
public enum PickedFile {
    /// Copies `source` to `dest` through `NSFileCoordinator`: a file provider's file not yet on the
    /// phone (iCloud Drive) is downloaded first, never copied as its placeholder. Returns the copy's
    /// size; nil when it can't be read or written, leaving no partial copy at `dest` (a file already
    /// there is never removed).
    public static func copy(_ source: URL, to dest: URL) -> Int? {
        copy(source, to: dest, coordinate: coordinatedRead)
    }

    /// A coordinated read of `url`: `body` gets the readable URL; nil when coordination failed.
    typealias Coordinate = (_ url: URL, _ body: (URL) -> Void) -> NSError?

    static let coordinatedRead: Coordinate = { url, body in
        var error: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &error, byAccessor: body)
        return error
    }

    /// `copy`, with the coordination given (tests pass a plain read where no coordinator runs).
    static func copy(_ source: URL, to dest: URL, coordinate: Coordinate) -> Int? {
        let existed = FileManager.default.fileExists(atPath: dest.path)
        var copyError: Error?
        let coordinationError = coordinate(source) { readable in
            do {
                try FileManager.default.copyItem(at: readable, to: dest)
            } catch {
                copyError = error
            }
        }
        guard coordinationError == nil, copyError == nil else {
            if !existed { try? FileManager.default.removeItem(at: dest) }
            return nil
        }
        return (try? dest.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    }
}
