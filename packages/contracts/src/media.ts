import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * Media: attachments the owner uploads, and read grants for files the renderer
 * may show. Browser-safe: Schema and RPC definitions only.
 */

/** The media allow-list: sniffed mime → stored file extension. No SVG, QuickTime or AVIF. */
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
  size: Schema.Int,
});
export type AttachmentRef = typeof AttachmentRef.Type;

export const MediaGrant = Schema.Struct({
  /** `"/files?cap=<cap>"`, relative to the server origin. */
  url: Schema.String,
  mime: MediaMime,
  kind: MediaKind,
  size: Schema.Int,
});
export type MediaGrant = typeof MediaGrant.Type;

export const MediaSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("attachment"), attachmentId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("path"), threadId: Schema.String, path: Schema.String }),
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

export class AttachmentRejected extends Schema.TaggedError<AttachmentRejected>()(
  "AttachmentRejected",
  { reason: AttachmentRejectedReason },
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
   */
  Rpc.make("BeginAttachment", {
    payload: { name: Schema.String, mime: Schema.String, size: Schema.Int },
    success: Schema.Struct({ attachmentId: Schema.String }),
    error: Schema.Union([AttachmentRejected, DbError]),
  }),
  /**
   * `unknown` for an unknown or committed upload, or `offset !== received`.
   * `too-large` when the chunk exceeds `UPLOAD_CHUNK_BYTES` or overruns the declared size.
   */
  Rpc.make("AppendAttachmentChunk", {
    payload: {
      attachmentId: Schema.String,
      offset: Schema.Int,
      bytes: Schema.Uint8ArrayFromBase64,
    },
    error: AttachmentRejected,
  }),
  /**
   * `incomplete` when `received !== size`; `unsupported-type` when the sniffed type is
   * not allowed; `type-mismatch` when its kind differs from the declared mime's kind.
   * The stored `mime` is the sniffed one.
   */
  Rpc.make("CommitAttachment", {
    payload: { attachmentId: Schema.String },
    success: AttachmentRef,
    error: Schema.Union([AttachmentRejected, DbError]),
  }),
  /** Removes an in-progress upload or a committed pending attachment; a no-op otherwise. */
  Rpc.make("DiscardAttachment", { payload: { attachmentId: Schema.String } }),
  /** A capability URL for one media file; it dies with the server. */
  Rpc.make("GrantMedia", {
    payload: { source: MediaSource },
    success: MediaGrant,
    error: Schema.Union([MediaUnavailable, NotFound]),
  }),
);
