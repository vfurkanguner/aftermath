import { randomUUID } from "node:crypto";
import { type Note, NOTE_TITLE_MAX_CHARS } from "@aftermath/contracts";
import { Clock, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Note rows (`notes`, migration 0057). Times come from the Effect clock (epoch ms). A Global note
 * has `project_id` NULL. An edit that changes nothing keeps `updated_at`, so the list order only
 * moves when a note really changed.
 */

interface Row {
  readonly id: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly body: string;
  readonly createdMs: number;
  readonly updatedMs: number;
  readonly pinned: number;
  readonly archivedMs: number | null;
}

const toNote = (row: Row): Note => ({
  id: row.id,
  projectId: row.projectId,
  title: row.title,
  body: row.body,
  createdMs: Number(row.createdMs),
  updatedMs: Number(row.updatedMs),
  pinned: Number(row.pinned) === 1,
  archivedMs: row.archivedMs === null ? null : Number(row.archivedMs),
});

/** A title on one line, trimmed, at most `NOTE_TITLE_MAX_CHARS` code points. */
export const cleanTitle = (title: string): string =>
  Array.from(title.replace(/\s+/g, " ").trim()).slice(0, NOTE_TITLE_MAX_CHARS).join("");

/** Pinned first, then the most recently updated (the id breaks ties, so the order is stable). */
export const list = (projectId: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      projectId === null
        ? yield* sql<Row>`SELECT id, project_id AS "projectId", title, body, created_at AS "createdMs", updated_at AS "updatedMs",
            pinned, archived_at AS "archivedMs" FROM notes WHERE project_id IS NULL
            ORDER BY pinned DESC, updated_at DESC, id`
        : yield* sql<Row>`SELECT id, project_id AS "projectId", title, body, created_at AS "createdMs", updated_at AS "updatedMs",
            pinned, archived_at AS "archivedMs" FROM notes WHERE project_id = ${projectId}
            ORDER BY pinned DESC, updated_at DESC, id`;
    return rows.map(toNote);
  });

export const get = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT id, project_id AS "projectId", title, body, created_at AS "createdMs", updated_at AS "updatedMs",
            pinned, archived_at AS "archivedMs" FROM notes WHERE id = ${id}`;
    const row = rows[0];
    return row === undefined ? Option.none<Note>() : Option.some(toNote(row));
  });

export const projectExists = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ found: number }>`SELECT 1 AS found FROM projects WHERE id = ${projectId}`;
    return rows.length > 0;
  });

export const create = (projectId: string | null, title: string, body: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const id = randomUUID();
    yield* sql`INSERT INTO notes (id, project_id, title, body, created_at, updated_at, pinned, archived_at)
      VALUES (${id}, ${projectId}, ${cleanTitle(title)}, ${body}, ${now}, ${now}, 0, NULL)`;
    return id;
  });

export type UpdateOutcome = "ok" | "missing" | "archived" | "stale";

/**
 * Sets title and body; `updated_at` moves only when either changed. An archived note is not
 * written (read-only until restored), nor one whose `updated_at` is no longer `baseUpdatedMs`
 * (when given): the edit started from an older version.
 */
export const update = (id: string, title: string, body: string, baseUpdatedMs?: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const clean = cleanTitle(title);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ updatedMs: number; archivedMs: number | null }>`SELECT updated_at AS "updatedMs",
          archived_at AS "archivedMs" FROM notes WHERE id = ${id}`;
        const row = rows[0];
        if (row === undefined) return "missing" as UpdateOutcome;
        if (row.archivedMs !== null) return "archived" as UpdateOutcome;
        if (baseUpdatedMs !== undefined && Number(row.updatedMs) !== baseUpdatedMs) return "stale" as UpdateOutcome;
        yield* sql`UPDATE notes SET title = ${clean}, body = ${body}, updated_at = ${now}
          WHERE id = ${id} AND (title IS NOT ${clean} OR body IS NOT ${body})`;
        return "ok" as UpdateOutcome;
      }),
    );
  });

/** False: no such note. Pinning keeps `updated_at`. */
export const setPinned = (id: string, pinned: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const found = yield* sql<{ found: number }>`SELECT 1 AS found FROM notes WHERE id = ${id}`;
    if (found.length === 0) return false;
    yield* sql`UPDATE notes SET pinned = ${pinned ? 1 : 0} WHERE id = ${id}`;
    return true;
  });

/** Archives (keeps the first archive time) or restores a note. False: no such note. */
export const setArchived = (id: string, archived: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const found = yield* sql<{ found: number }>`SELECT 1 AS found FROM notes WHERE id = ${id}`;
    if (found.length === 0) return false;
    if (archived) yield* sql`UPDATE notes SET archived_at = COALESCE(archived_at, ${now}) WHERE id = ${id}`;
    else yield* sql`UPDATE notes SET archived_at = NULL WHERE id = ${id}`;
    return true;
  });
