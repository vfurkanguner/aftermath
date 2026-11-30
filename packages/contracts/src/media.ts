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
 * The longest attachment name the server stores, in UTF-16 code units. The server also
 * strips NUL and other control characters; a longer name is cut, never rejected.
 */
export const ATTACHMENT_NAME_MAX = 255;

/** File extensions an agent-mentioned path may carry to be treated as media. */
export const MEDIA_PATH_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "mp4", "webm"] as const;

/** The token-free route that serves granted media bytes. */
export const FILES_PATH = "/files";
/** The query parameter carrying a media capability on `FILES_PATH`. */
export const FILE_CAP_PARAM = "cap";

/** A stored attachment as the client sees it. No path: the renderer never learns where a file lives. */
export const AttachmentRef = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mime: MediaMime,
  kind: MediaKind,
  size: NonNegativeInt,
});
export type AttachmentRef = typeof AttachmentRef.Type;

/**
 * An attachment as a persisted `user-message` row carries it. `mime` is a plain string so
 * stored rows keep decoding if the allow-list ever changes; only new uploads are checked.
 */
export const StoredAttachmentRef = Schema.Struct({
  ...AttachmentRef.fields,
  mime: Schema.String,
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
    kind: Schema.NullOr(MediaKind),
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
  Rpc.make("GrantMedia", {
    payload: { source: MediaSource },
    success: MediaGrant,
    error: Schema.Union([MediaUnavailable, NotFound, DbError]),
  }),
);
