import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { DbError, NotFound, StorageError } from "./errors.js";

/*
 * Media: attachments the owner uploads, and read grants for files the renderer
 * may show. Browser-safe: Schema and RPC definitions only.
 */

/**
 * The media allow-list: sniffed mime → stored file extension. No SVG, QuickTime or AVIF.
 * It judges new uploads only; stored `user-message` rows decode `mime` as a plain string.
 */
export const MEDIA_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
} as const;

export const MediaMime = Schema.Literals(
  Object.keys(MEDIA_TYPES) as ReadonlyArray<keyof typeof MEDIA_TYPES>,
);
export type MediaMime = typeof MediaMime.Type;

export const MediaKind = Schema.Literals(["image", "video"]);
export type MediaKind = typeof MediaKind.Type;

const IMAGE_MIME_PREFIX = "image/";
const VIDEO_MIME_PREFIX = "video/";

/** `image/*` → image, `video/*` → video, else null. Does not check the allow-list. */
export const mediaKindOf = (mime: string): MediaKind | null =>
  mime.startsWith(IMAGE_MIME_PREFIX) ? "image" : mime.startsWith(VIDEO_MIME_PREFIX) ? "video" : null;

/** 3.75 MiB, so the base64 block stays within the Messages API 5 MiB per-image cap. */
export const IMAGE_MAX_BYTES = 3_932_160;
/** 100 MiB. */
export const VIDEO_MAX_BYTES = 104_857_600;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** 512 KiB: the largest chunk `AppendAttachmentChunk` accepts. */
export const UPLOAD_CHUNK_BYTES = 524_288;

export const maxBytesFor = (kind: MediaKind): number =>
  kind === "image" ? IMAGE_MAX_BYTES : VIDEO_MAX_BYTES;

/**
 * Any file the owner attaches (owner request 2026-12-10), judged by its content at commit:
 * `image`/`video` are the media allow-list above (unchanged); `pdf` goes to the agent as a document
 * block; `text` (UTF-8 without NULs, whatever its extension) is inlined as a fenced block up to the
 * inline cap; `file` is anything else (archives, office files, binaries), handed over as a path.
 */
export const AttachmentKind = Schema.Literals(["image", "video", "pdf", "text", "file"]);
export type AttachmentKind = typeof AttachmentKind.Type;

export const isMediaKind = (kind: AttachmentKind | null): kind is MediaKind => kind === "image" || kind === "video";

/** Settings (`attachments`): the size caps per kind the owner may change. Bytes. */
export const ATTACHMENTS_SETTINGS_KEY = "attachments";
export const AttachmentPrefs = Schema.Struct({
  /** The largest PDF accepted. */
  pdfMaxBytes: NonNegativeInt,
  /** The largest text file inlined into the prompt; a larger one goes to the agent as a path. */
  textInlineMaxBytes: NonNegativeInt,
  /** The largest text or other file accepted. */
  fileMaxBytes: NonNegativeInt,
});
export type AttachmentPrefs = typeof AttachmentPrefs.Type;
export const ATTACHMENT_DEFAULTS: AttachmentPrefs = {
  pdfMaxBytes: 26_214_400,
  textInlineMaxBytes: 2_097_152,
  fileMaxBytes: 104_857_600,
};
/** No cap may be set above this (1 GiB, the server's whole in-progress budget). */
export const ATTACHMENT_CAP_CEILING = 1_073_741_824;
/** Nor below this, so a cap can never refuse every file. */
export const ATTACHMENT_CAP_FLOOR = 1_024;
/** Inline text is capped lower: a prompt is not a file store. */
export const TEXT_INLINE_CEILING = 10_485_760;

/**
 * PDFs sent as document blocks (the Messages API reads them natively, text and page images): each
 * at most this size and page count. The CLI keeps a document in the conversation and sends it again
 * with every later request, and the API refuses a request over 32 MB (base64 adds a third), so a
 * thread's documents together stay within `PDF_DOCUMENT_THREAD_BYTES` (about 16 MB as base64,
 * leaving the rest for images and text). A PDF past any of them goes as a path.
 */
export const PDF_DOCUMENT_MAX_BYTES = 8_388_608;
export const PDF_DOCUMENT_MAX_PAGES = 100;
export const PDF_DOCUMENT_THREAD_BYTES = 12_582_912;
/**
 * Text inlined into one turn's prompt, all files together (about 64k tokens): past it, a text file
 * goes as a path, first come first served, so a large JSON or log never overflows the model's
 * context. It caps the owner's per-file `textInlineMaxBytes` too.
 */
export const TEXT_INLINE_TURN_BYTES = 262_144;

/** The upload cap for a kind: images and videos fixed, the rest from the owner's settings. */
export const attachmentMaxBytes = (kind: AttachmentKind, prefs: AttachmentPrefs): number => {
  switch (kind) {
    case "image":
      return IMAGE_MAX_BYTES;
    case "video":
      return VIDEO_MAX_BYTES;
    case "pdf":
      return prefs.pdfMaxBytes;
    default:
      return prefs.fileMaxBytes;
  }
};

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
};

/** Extensions that name a text file, with the fence language for each ("" for none). */
const TEXT_EXTENSIONS: Readonly<Record<string, string>> = {
  txt: "", text: "", log: "", md: "markdown", markdown: "markdown", mdx: "mdx", rst: "rst", adoc: "asciidoc",
  json: "json", jsonc: "jsonc", json5: "json5", ndjson: "json", jsonl: "json", geojson: "json",
  csv: "csv", tsv: "tsv", yaml: "yaml", yml: "yaml", toml: "toml", ini: "ini", cfg: "ini", conf: "",
  env: "dotenv", properties: "properties", xml: "xml", plist: "xml", svg: "svg", html: "html", htm: "html",
  css: "css", scss: "scss", sass: "sass", less: "less",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", ts: "typescript", mts: "typescript",
  cts: "typescript", tsx: "tsx", vue: "vue", svelte: "svelte", astro: "astro",
  py: "python", pyi: "python", rb: "ruby", php: "php", pl: "perl", lua: "lua", r: "r", jl: "julia",
  go: "go", rs: "rust", swift: "swift", kt: "kotlin", kts: "kotlin", java: "java", scala: "scala",
  groovy: "groovy", gradle: "groovy", c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp",
  hh: "cpp", m: "objectivec", mm: "objectivec", cs: "csharp", fs: "fsharp", dart: "dart", ex: "elixir",
  exs: "elixir", erl: "erlang", hs: "haskell", ml: "ocaml", clj: "clojure", zig: "zig", nim: "nim",
  sh: "bash", bash: "bash", zsh: "zsh", fish: "fish", ps1: "powershell", bat: "batch",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf", prisma: "prisma", tf: "hcl", hcl: "hcl",
  dockerfile: "dockerfile", makefile: "makefile", cmake: "cmake", diff: "diff", patch: "diff",
  tex: "latex", bib: "bibtex", srt: "srt", vtt: "vtt", ics: "", gitignore: "", lock: "",
};
/** Whole file names that are text (no useful extension). */
const TEXT_NAMES: Readonly<Record<string, string>> = {
  dockerfile: "dockerfile", makefile: "makefile", gemfile: "ruby", rakefile: "ruby", procfile: "",
  license: "", readme: "", changelog: "", ".gitignore": "", ".env": "dotenv", ".editorconfig": "ini",
};

/** The code fence language for a text file's name ("" when none fits). */
export const textLanguageOf = (name: string): string => {
  const lower = name.toLowerCase();
  if (Object.hasOwn(TEXT_NAMES, lower)) return TEXT_NAMES[lower] as string;
  const ext = extensionOf(name);
  return Object.hasOwn(TEXT_EXTENSIONS, ext) ? (TEXT_EXTENSIONS[ext] as string) : "";
};

/** Whether the name looks like a text file's; the server still decides by the bytes. */
export const isTextName = (name: string): boolean =>
  Object.hasOwn(TEXT_NAMES, name.toLowerCase()) || Object.hasOwn(TEXT_EXTENSIONS, extensionOf(name));

const TEXT_MIMES = new Set([
  "application/json", "application/ld+json", "application/xml", "application/javascript",
  "application/x-javascript", "application/typescript", "application/x-sh", "application/x-yaml",
  "application/yaml", "application/toml", "application/sql", "application/graphql", "application/x-ndjson",
]);

/**
 * The kind a file is declared as, before its bytes are seen (the client's `File.type` and name):
 * an allowed media mime is image or video; a PDF by mime or name; text by mime or name; else file.
 * It picks the size cap at Begin; the commit judges again by the bytes.
 */
export const declaredKindOf = (mime: string, name: string): AttachmentKind => {
  const media = Object.hasOwn(MEDIA_TYPES, mime) ? mediaKindOf(mime) : null;
  if (media !== null) return media;
  if (mime === "application/pdf" || extensionOf(name) === "pdf") return "pdf";
  if (mime.startsWith("text/") || TEXT_MIMES.has(mime) || isTextName(name)) return "text";
  return "file";
};

/**
 * How a sent attachment reaches the agent: an image block, a document block, a fenced text block,
 * or its path on disk (videos, other files, and a PDF or text file past its inline limits).
 */
export type AttachmentDelivery = "image" | "document" | "inline" | "path";

/**
 * Each attachment's delivery, in order. `inline` is the server's judgment at bind (a text file
 * within the owner's inline cap; a PDF within the document limits and what is left of the thread's
 * document budget, earlier turns' documents counted); one turn's documents also never pass
 * `PDF_DOCUMENT_THREAD_BYTES` together, nor its inlined text `TEXT_INLINE_TURN_BYTES`, each first
 * come first served.
 */
export const planAttachmentDelivery = (
  attachments: ReadonlyArray<{ readonly kind: AttachmentKind; readonly size: number; readonly inline: boolean }>,
): ReadonlyArray<AttachmentDelivery> => {
  let documentBytes = 0;
  let textBytes = 0;
  return attachments.map((a): AttachmentDelivery => {
    if (a.kind === "image") return "image";
    if (a.kind === "text") {
      if (!a.inline || textBytes + a.size > TEXT_INLINE_TURN_BYTES) return "path";
      textBytes += a.size;
      return "inline";
    }
    if (a.kind === "pdf" && a.inline && documentBytes + a.size <= PDF_DOCUMENT_THREAD_BYTES) {
      documentBytes += a.size;
      return "document";
    }
    return "path";
  });
};

/** One secret the scanner found in an inlined text attachment: its kind and a masked form only. */
export const AttachmentSecretHit = Schema.Struct({ kind: Schema.String, masked: Schema.String });
export type AttachmentSecretHit = typeof AttachmentSecretHit.Type;

/**
 * The longest attachment name the server stores, in UTF-16 code units. The server also
 * strips NUL and other control characters; a longer name is cut, never rejected.
 */
export const ATTACHMENT_NAME_MAX = 255;

/** File extensions an agent-mentioned path may carry to be treated as media. */
export const MEDIA_PATH_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "mp4", "webm"] as const;

/** How much of a text attachment `PreviewAttachment` returns. */
export const ATTACHMENT_PREVIEW_BYTES = 65_536;

/** The token-free route that serves granted media bytes. */
export const FILES_PATH = "/files";
/** The query parameter carrying a media capability on `FILES_PATH`. */
export const FILE_CAP_PARAM = "cap";

/** A stored attachment as the client sees it. No path: the renderer never learns where a file lives. */
export const AttachmentRef = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The sniffed type: a `MEDIA_TYPES` key for media, else what the bytes (or, for text, the name) say. */
  mime: Schema.String,
  kind: AttachmentKind,
  size: NonNegativeInt,
  /**
   * `CommitAttachment` only: secrets the scanner found in a text file that will be inlined. The
   * composer warns before such a file is sent; never stored.
   */
  secrets: Schema.optionalKey(Schema.Array(AttachmentSecretHit)),
});
export type AttachmentRef = typeof AttachmentRef.Type;

/**
 * An attachment as a persisted `user-message` row carries it. `mime` is a plain string so
 * stored rows keep decoding if the allow-list ever changes; only new uploads are checked.
 */
export const StoredAttachmentRef = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mime: Schema.String,
  /** A plain string, like `mime`: a kind added later still decodes on an older client. */
  kind: Schema.String,
  size: NonNegativeInt,
});
export type StoredAttachmentRef = typeof StoredAttachmentRef.Type;

export const MediaGrant = Schema.Struct({
  /** `"/files?cap=<cap>"`, relative to the server origin. */
  url: Schema.String,
  mime: MediaMime,
  kind: MediaKind,
  size: NonNegativeInt,
});
export type MediaGrant = typeof MediaGrant.Type;

export const MediaSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("attachment"), attachmentId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("path"), threadId: Schema.String, path: Schema.String }),
  /**
   * A failure screenshot of a card's newest kept test report: granted only when `path` is one the
   * report lists, inside the data dir's kept reports (never a path the suite's report.json named).
   */
  Schema.Struct({ kind: Schema.Literal("test-screenshot"), cardId: Schema.String, path: Schema.String }),
]);
export type MediaSource = typeof MediaSource.Type;

export const AttachmentRejectedReason = Schema.Literals([
  "too-large",
  "unsupported-type",
  "type-mismatch",
  "too-many",
  "incomplete",
  "unknown",
  "already-sent",
]);
export type AttachmentRejectedReason = typeof AttachmentRejectedReason.Type;

/**
 * `attachmentId` names the attachment that failed, when one is known (always on Append,
 * Commit and per-id `SendMessage` failures). `kind` is the kind the server judged: the
 * sniffed kind at commit, the declared mime's kind at begin, and null when no allowed
 * kind is known. Clients choose copy (e.g. which size limit) from `kind`, never from
 * the browser's `File.type`.
 */
export class AttachmentRejected extends Schema.TaggedError<AttachmentRejected>()(
  "AttachmentRejected",
  {
    reason: AttachmentRejectedReason,
    attachmentId: Schema.optionalKey(Schema.String),
    kind: Schema.NullOr(AttachmentKind),
    /** `too-large`: the cap that was passed, in bytes, so the copy can name it. */
    maxBytes: Schema.optionalKey(NonNegativeInt),
  },
) {}

export const MediaUnavailableReason = Schema.Literals(["not-found", "outside-roots", "not-media"]);
export type MediaUnavailableReason = typeof MediaUnavailableReason.Type;

export class MediaUnavailable extends Schema.TaggedError<MediaUnavailable>()("MediaUnavailable", {
  reason: MediaUnavailableReason,
}) {}

export const MediaRpcs = RpcGroup.make(
  /**
   * Starts an upload; the returned id is also the upload id. `too-large` when
   * `size > maxBytesFor(kind)`, `unsupported-type` when `mime` is not a `MEDIA_TYPES` key.
   * The server bounds in-progress uploads: `too-many` past its count limit, `too-large` past
   * its total-bytes limit. `name` is stored without control characters, cut to
   * `ATTACHMENT_NAME_MAX`.
   */
  Rpc.make("BeginAttachment", {
    payload: { name: Schema.String, mime: Schema.String, size: NonNegativeInt },
    success: Schema.Struct({ attachmentId: Schema.String }),
    error: Schema.Union([AttachmentRejected, DbError, StorageError]),
  }),
  /**
   * `unknown` for an unknown or committed upload, or `offset !== received`.
   * `too-large` when the chunk exceeds `UPLOAD_CHUNK_BYTES` or overruns the declared size.
   */
  Rpc.make("AppendAttachmentChunk", {
    payload: {
      attachmentId: Schema.String,
      offset: NonNegativeInt,
      bytes: Schema.Uint8ArrayFromBase64,
    },
    error: Schema.Union([AttachmentRejected, StorageError]),
  }),
  /**
   * `incomplete` when `received !== size`; `unsupported-type` when the sniffed type is
   * not allowed; `type-mismatch` when its kind differs from the declared mime's kind.
   * The stored `mime` is the sniffed one.
   */
  Rpc.make("CommitAttachment", {
    payload: { attachmentId: Schema.String },
    success: AttachmentRef,
    error: Schema.Union([AttachmentRejected, DbError, StorageError]),
  }),
  /**
   * Removes an in-progress upload or a committed pending attachment; a no-op otherwise
   * (an unknown or already-sent id is not an error). Fails only when the removal itself fails.
   */
  Rpc.make("DiscardAttachment", {
    payload: { attachmentId: Schema.String },
    error: Schema.Union([DbError, StorageError]),
  }),
  /**
   * A capability URL for one media file; it dies with the server.
   * `NotFound` is the one error for an unknown attachment id (`what: "attachment"`) or an
   * unknown thread (`what: "thread"`). `MediaUnavailable` judges a known source:
   * `not-found` for a path (or a stored attachment file) that does not exist,
   * `outside-roots` and `not-media` as named.
   */
  /**
   * The start of a text attachment (at most `ATTACHMENT_PREVIEW_BYTES`, decoded as UTF-8), for the
   * transcript's quick preview. `MediaUnavailable` `not-media` for a non-text attachment.
   */
  Rpc.make("PreviewAttachment", {
    payload: { attachmentId: Schema.String },
    success: Schema.Struct({ text: Schema.String, truncated: Schema.Boolean }),
    error: Schema.Union([MediaUnavailable, NotFound, DbError]),
  }),
  /**
   * Opens a sent attachment's stored file in its default app (`open`), or shows it in Finder
   * (`reveal`), on this Mac. Refused (`NotFound`) to a remote caller: the file is on the host.
   */
  Rpc.make("OpenAttachment", {
    payload: { attachmentId: Schema.String, reveal: Schema.Boolean },
    error: Schema.Union([MediaUnavailable, NotFound, DbError]),
  }),
  Rpc.make("GrantMedia", {
    payload: { source: MediaSource },
    success: MediaGrant,
    error: Schema.Union([MediaUnavailable, NotFound, DbError]),
  }),
);
