import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/*
 * Turn bookmarks (phase 10, spec §11.7): the owner marks a turn from the turn rail, and Spotlight
 * lists the marks. Browser-safe: Schema and RPC definitions only. A bookmark is a
 * `(thread, turn)` pair; the server adds the thread's project and title and a short preview of the
 * turn's prompt when it lists them.
 */

/** Longest prompt preview a listed bookmark carries, in characters. */
export const BOOKMARK_PREVIEW_MAX_CHARS = 120;

/** Why a bookmark call failed: the database, or a turn the thread does not have. */
export const BOOKMARK_FAILURE_REASONS = ["db", "unknown-turn"] as const;
export type BookmarkFailureReason = (typeof BOOKMARK_FAILURE_REASONS)[number];

export const Bookmark = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
  projectId: Schema.String,
  threadTitle: Schema.String,
  /** The turn's prompt, plain text, at most `BOOKMARK_PREVIEW_MAX_CHARS` long. */
  preview: Schema.String,
  createdMs: Schema.Number,
});
export type Bookmark = typeof Bookmark.Type;

export class BookmarkFailed extends Schema.TaggedError<BookmarkFailed>()("BookmarkFailed", {
  reason: Schema.Literals(BOOKMARK_FAILURE_REASONS),
}) {}

export const BookmarkRpcs = RpcGroup.make(
  /** Newest first; `threadId: null` lists every thread's bookmarks. */
  Rpc.make("ListBookmarks", {
    payload: { threadId: Schema.NullOr(Schema.String) },
    success: Schema.Array(Bookmark),
    error: BookmarkFailed,
  }),
  /** `on: true` upserts the bookmark, `on: false` deletes it; returns the stored state. */
  Rpc.make("SetBookmark", {
    payload: { threadId: Schema.String, turnId: Schema.String, on: Schema.Boolean },
    success: Schema.Struct({ on: Schema.Boolean }),
    error: BookmarkFailed,
  }),
);
