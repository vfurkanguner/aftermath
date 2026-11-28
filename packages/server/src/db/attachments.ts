import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AttachmentRef } from "@aftermath/contracts";

/**
 * An attachment as stored. `threadId`/`turnId` are null while it is pending (uploaded,
 * not yet bound to a sent message). `fileName` is `<id>.<MEDIA_TYPES[mime]>`.
 */
export const AttachmentRow = Schema.Struct({
  ...AttachmentRef.fields,
  threadId: Schema.NullOr(Schema.String),
  turnId: Schema.NullOr(Schema.String),
  fileName: Schema.String,
  createdAt: Schema.String,
});
export type AttachmentRow = typeof AttachmentRow.Type;

const COLUMNS = `id, thread_id AS threadId, turn_id AS turnId, name, mime, kind, size,
  file_name AS fileName, created_at AS createdAt`;

const query = (text: string, params: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params));

const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: AttachmentRow,
  execute: (id) => query(`SELECT ${COLUMNS} FROM attachments WHERE id = ?`, [id]),
});
const pendingBefore = SqlSchema.findAll({
  Request: Schema.String,
  Result: AttachmentRow,
  execute: (iso) =>
    query(
      `SELECT ${COLUMNS} FROM attachments WHERE thread_id IS NULL AND created_at < ? AND NOT EXISTS (SELECT 1 FROM card_attachments ca WHERE ca.attachment_id = attachments.id) ORDER BY created_at, rowid`,
      [iso],
    ),
});
const fileNames = SqlSchema.findAll({
  Request: Schema.Void,
  Result: Schema.Struct({ fileName: Schema.String }),
  execute: () => query("SELECT file_name AS fileName FROM attachments", []),
});

export const toRef = (row: AttachmentRow): AttachmentRef => ({
  id: row.id,
  name: row.name,
  mime: row.mime,
  kind: row.kind,
  size: row.size,
});

/** A committed upload, not yet bound to a message. */
export const insertPending = (row: {
  readonly id: string;
  readonly name: string;
  readonly mime: AttachmentRef["mime"];
  readonly kind: AttachmentRef["kind"];
  readonly size: number;
  readonly fileName: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`INSERT INTO attachments (id, name, mime, kind, size, file_name, created_at)
      VALUES (${row.id}, ${row.name}, ${row.mime}, ${row.kind}, ${row.size}, ${row.fileName}, ${now})`;
  }).pipe(Effect.orDie);

export const get = (id: string) => byId(id).pipe(Effect.orDie);

/** Binds still-pending attachments to a turn in one statement; bound or unknown ids are left alone. */
export const bind = (ids: ReadonlyArray<string>, threadId: string, turnId: string) =>
  Effect.gen(function* () {
    if (ids.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      `UPDATE attachments SET thread_id = ?, turn_id = ? WHERE thread_id IS NULL AND id IN (${ids
        .map(() => "?")
        .join(", ")})`,
      [threadId, turnId, ...ids],
    );
  }).pipe(Effect.orDie);

export const remove = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM attachments WHERE id = ${id}`;
  }).pipe(Effect.orDie);

/**
 * The sweep's delete: only a still-pending attachment no card links. Returns whether a row was
 * deleted. `Cards.addImage` links in one statement that re-checks the attachment, so a link
 * and this delete can never both win.
 */
export const removeUnlinkedPending = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`DELETE FROM attachments WHERE id = ${id} AND thread_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM card_attachments ca WHERE ca.attachment_id = attachments.id) RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/**
 * Pending attachments created before `iso` (an ISO-8601 UTC string), oldest first. A card's
 * images are pending until a run sends them and never expire: they are skipped here.
 */
export const pendingOlderThan = (iso: string) => pendingBefore(iso).pipe(Effect.orDie);

/** Every stored file name, bound or pending: what the attachments dir may legitimately hold. */
export const listFileNames = () =>
  fileNames(undefined).pipe(
    Effect.map((rows) => rows.map((r) => r.fileName)),
    Effect.orDie,
  );
