import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AttachmentRef } from "@aftermath/contracts";

/**
 * An attachment as stored. `threadId`/`turnId` are null while it is pending (uploaded,
 * not yet bound to a sent message). `fileName` is the path under the attachments dir:
 * `<id>.<ext>` while pending, `<threadFolder>/<id>.<ext>` once bound (`bindForTurn` moves it);
 * a row returned to pending keeps its folder until it is bound again.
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
/**
 * A queued message's attachments (0021) stay pending until the queue sends it, however long that
 * takes: like a card's images, the boot sweep never expires them.
 */
const QUEUED_ATTACHMENT =
  "SELECT 1 FROM queued_messages q, json_each(q.attachments) j WHERE json_extract(j.value, '$.id') = attachments.id";
const pendingBefore = SqlSchema.findAll({
  Request: Schema.String,
  Result: AttachmentRow,
  execute: (iso) =>
    query(
      `SELECT ${COLUMNS} FROM attachments WHERE thread_id IS NULL AND created_at < ? AND NOT EXISTS (SELECT 1 FROM card_attachments ca WHERE ca.attachment_id = attachments.id) AND NOT EXISTS (${QUEUED_ATTACHMENT}) ORDER BY created_at, rowid`,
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
  /** Remote access: the uploader's remote account; null (or absent) for this Mac's own window. */
  readonly accountId?: string | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    const accountId = row.accountId ?? null;
    yield* sql`INSERT INTO attachments (id, name, mime, kind, size, file_name, created_at, account_id)
      VALUES (${row.id}, ${row.name}, ${row.mime}, ${row.kind}, ${row.size}, ${row.fileName}, ${now}, ${accountId})`;
  }).pipe(Effect.orDie);

/** Remote access: the stored attachment's uploader account (`Some(null)`: this Mac's window), `None` when absent. */
export const uploaderOf = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ accountId: string | null }>`SELECT account_id AS accountId FROM attachments WHERE id = ${id}`;
    const row = rows[0];
    return row === undefined ? Option.none<string | null>() : Option.some(row.accountId);
  }).pipe(Effect.orDie);

/**
 * Migration (remote access, Task 9): the account that uploaded an attachment. Null for every row
 * this Mac's own window made (all rows before it); a remote upload records its paired account, and
 * only that account may use it later.
 */
export const attachmentAccountMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN account_id TEXT`;
});

export const get = (id: string) => byId(id).pipe(Effect.orDie);

/**
 * Bytes of the PDFs a thread was already sent that may have gone as document blocks (within
 * `maxBytes`): what the conversation carries into every later request. Counted generously: one
 * that went as a path for its page count is counted too.
 */
export const threadDocumentBytes = (threadId: string, maxBytes: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ total: number | null }>`SELECT SUM(size) AS total FROM attachments
      WHERE thread_id = ${threadId} AND kind = 'pdf' AND size <= ${maxBytes}`;
    return rows[0]?.total ?? 0;
  }).pipe(Effect.orDie);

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
 * The sweep's delete: only a still-pending attachment no card links and no queued message holds. Returns whether a row was
 * deleted. `Cards.addImage` links in one statement that re-checks the attachment, so a link
 * and this delete can never both win.
 */
export const removeUnlinkedPending = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`DELETE FROM attachments WHERE id = ${id} AND thread_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM card_attachments ca WHERE ca.attachment_id = attachments.id)
      AND NOT EXISTS (SELECT 1 FROM queued_messages q, json_each(q.attachments) j WHERE json_extract(j.value, '$.id') = attachments.id)
      RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/**
 * Pending attachments created before `iso` (an ISO-8601 UTC string), oldest first. A card's
 * images and a queued message's attachments are pending until sent and never expire: they are
 * skipped here.
 */
export const pendingOlderThan = (iso: string) => pendingBefore(iso).pipe(Effect.orDie);

/** A row's file name (its path relative to the attachments dir): set when its file moves folder. */
export const setFileName = (id: string, fileName: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE attachments SET file_name = ${fileName} WHERE id = ${id}`;
  }).pipe(Effect.orDie);

/** Every row's id, thread and file name: the boot sweep's per-thread folder reconcile. */
export const listPlacements = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: string; readonly threadId: string | null; readonly fileName: string }>`
      SELECT id, thread_id AS threadId, file_name AS fileName FROM attachments`;
  }).pipe(Effect.orDie);

/**
 * Every stored file name (relative to the attachments dir: `<id>.<ext>` pending, `<thread>/<id>.<ext>`
 * once sent), bound or pending: what the attachments dir may legitimately hold.
 */
export const listFileNames = () =>
  fileNames(undefined).pipe(
    Effect.map((rows) => rows.map((r) => r.fileName)),
    Effect.orDie,
  );
