import { BOOKMARK_PREVIEW_MAX_CHARS, type Bookmark } from "@aftermath/contracts";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Bookmark rows (phase 10, `bookmarks`, migration 0011). Listing joins `threads` for the project
 * and title, and takes the preview from the turn's stored `user-message` text (index
 * `messages_type_thread_turn`). `created_ms` comes from the Effect clock; nothing here reads
 * `messages.at` (ISO text).
 */

interface Row {
  readonly threadId: string;
  readonly turnId: string;
  readonly createdMs: number;
  readonly projectId: string;
  readonly threadTitle: string;
  readonly prompt: string | null;
}

/** Whitespace runs folded to one space, cut to `BOOKMARK_PREVIEW_MAX_CHARS` code points. */
const previewOf = (prompt: string | null): string =>
  Array.from((prompt ?? "").replace(/\s+/g, " ").trim())
    .slice(0, BOOKMARK_PREVIEW_MAX_CHARS)
    .join("");

const toBookmark = (row: Row): Bookmark => ({
  threadId: row.threadId,
  turnId: row.turnId,
  projectId: row.projectId,
  threadTitle: row.threadTitle,
  preview: previewOf(row.prompt),
  createdMs: Number(row.createdMs),
});

/** Newest first; every thread's when `threadId` is null. */
export const list = (threadId: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      threadId === null
        ? yield* sql<Row>`SELECT b.thread_id AS "threadId", b.turn_id AS "turnId", b.created_ms AS "createdMs",
            t.project_id AS "projectId", t.title AS "threadTitle",
            (SELECT json_extract(m.body, '$.text') FROM messages m
              WHERE m.type = 'user-message' AND m.thread_id = b.thread_id AND m.turn_id = b.turn_id
              LIMIT 1) AS "prompt"
            FROM bookmarks b JOIN threads t ON t.id = b.thread_id
            ORDER BY b.created_ms DESC, b.thread_id, b.turn_id`
        : yield* sql<Row>`SELECT b.thread_id AS "threadId", b.turn_id AS "turnId", b.created_ms AS "createdMs",
            t.project_id AS "projectId", t.title AS "threadTitle",
            (SELECT json_extract(m.body, '$.text') FROM messages m
              WHERE m.type = 'user-message' AND m.thread_id = b.thread_id AND m.turn_id = b.turn_id
              LIMIT 1) AS "prompt"
            FROM bookmarks b JOIN threads t ON t.id = b.thread_id
            WHERE b.thread_id = ${threadId}
            ORDER BY b.created_ms DESC, b.turn_id`;
    return rows.map(toBookmark);
  });

/** Whether `threadId` has a turn `turnId` (its `user-message` row). */
export const turnExists = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ found: number }>`SELECT 1 AS found FROM messages
      WHERE type = 'user-message' AND thread_id = ${threadId} AND turn_id = ${turnId} LIMIT 1`;
    return rows.length > 0;
  });

/** Upserts the bookmark; a second set keeps the first `created_ms`. */
export const set = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO bookmarks (thread_id, turn_id, created_ms) VALUES (${threadId}, ${turnId}, ${now})
      ON CONFLICT(thread_id, turn_id) DO NOTHING`;
  });

/** Deletes the bookmark; a missing one is not an error. */
export const remove = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bookmarks WHERE thread_id = ${threadId} AND turn_id = ${turnId}`;
  });
