import { Actor, QUEUE_PAUSE_REASONS, QueuedAttachment, type QueuedMessage, type QueuePauseReason } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The chat queue (0021): messages sent while a turn ran, in `position` order per thread, and the
 * threads whose queue waits for the owner's Send now. The service in `chat/message-queue.ts` is
 * the only writer.
 */

/** A queued message as stored: the client's view plus who queued it (their turn runs as theirs). */
export interface QueuedRow extends QueuedMessage {
  readonly threadId: string;
  readonly position: number;
  readonly actor: Actor | undefined;
  readonly actorIsOwner: boolean;
}

const decodeAttachments = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(QueuedAttachment)));
const decodeActor = Schema.decodeUnknownSync(Schema.fromJsonString(Actor));

interface StoredQueued {
  readonly id: string;
  readonly threadId: string;
  readonly position: number;
  readonly text: string;
  readonly attachments: string;
  readonly actor: string | null;
  readonly actorIsOwner: number;
  readonly createdAt: string;
}

const COLUMNS = `id, thread_id AS threadId, position, text, attachments, actor,
  actor_is_owner AS actorIsOwner, created_at AS createdAt`;

const toRow = (s: StoredQueued): QueuedRow => ({
  id: s.id,
  threadId: s.threadId,
  position: s.position,
  text: s.text,
  attachments: decodeAttachments(s.attachments),
  createdAt: s.createdAt,
  actor: s.actor === null ? undefined : decodeActor(s.actor),
  actorIsOwner: s.actorIsOwner !== 0,
});

/** The client's view of a row (no position, no actor). */
export const toQueued = (row: QueuedRow): QueuedMessage => ({
  id: row.id,
  text: row.text,
  attachments: row.attachments,
  createdAt: row.createdAt,
});

/** One thread's queue, oldest first. */
export const list = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredQueued>(
      `SELECT ${COLUMNS} FROM queued_messages WHERE thread_id = ? ORDER BY position, rowid`,
      [threadId],
    );
    return rows.map(toRow);
  }).pipe(Effect.orDie);

/** Every queue (for the workspace): thread id → its messages, oldest first. Empty queues are absent. */
export const listAll = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredQueued>(`SELECT ${COLUMNS} FROM queued_messages ORDER BY thread_id, position, rowid`);
    const byThread = new Map<string, QueuedRow[]>();
    for (const stored of rows) {
      const row = toRow(stored);
      const queue = byThread.get(row.threadId);
      if (queue === undefined) byThread.set(row.threadId, [row]);
      else queue.push(row);
    }
    return byThread as ReadonlyMap<string, ReadonlyArray<QueuedRow>>;
  }).pipe(Effect.orDie);

export const get = (threadId: string, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredQueued>(
      `SELECT ${COLUMNS} FROM queued_messages WHERE id = ? AND thread_id = ?`,
      [id, threadId],
    );
    return Option.fromNullishOr(rows[0]).pipe(Option.map(toRow));
  }).pipe(Effect.orDie);

/** Appends at the end of the thread's queue. */
export const append = (m: {
  readonly id: string;
  readonly threadId: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<QueuedAttachment>;
  readonly actor: Actor | undefined;
  readonly actorIsOwner: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO queued_messages (id, thread_id, position, text, attachments, actor, actor_is_owner, created_at)
      VALUES (${m.id}, ${m.threadId},
        (SELECT COALESCE(MAX(position), -1) + 1 FROM queued_messages WHERE thread_id = ${m.threadId}),
        ${m.text}, ${JSON.stringify(m.attachments)}, ${m.actor === undefined ? null : JSON.stringify(m.actor)},
        ${m.actorIsOwner ? 1 : 0}, ${new Date().toISOString()})`;
  }).pipe(Effect.orDie);

/** Deletes one message; whether it was there (a second remover, or a send that won, gets false). */
export const remove = (threadId: string, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`DELETE FROM queued_messages WHERE id = ${id} AND thread_id = ${threadId} RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** Ids of attachments some queued message holds, among `ids`: they are spoken for. */
export const queuedAttachmentIds = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) return new Set<string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ readonly id: string }>(
      `SELECT json_extract(j.value, '$.id') AS id FROM queued_messages q, json_each(q.attachments) j
        WHERE json_extract(j.value, '$.id') IN (${ids.map(() => "?").join(", ")})`,
      [...ids],
    );
    return new Set(rows.map((r) => r.id));
  }).pipe(Effect.orDie);

/** A queue that waits for a time of its own: its row's `at` is when it goes on. */
const UNTIL = "until";
export type Pause = { readonly reason: QueuePauseReason } | { readonly until: string };

/** Every thread's pause, by thread id. */
export const pauses = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly threadId: string; readonly reason: string; readonly at: string }>`SELECT thread_id AS threadId, reason, at FROM queue_pauses`;
    const known = new Set<string>(QUEUE_PAUSE_REASONS);
    // A reason this build does not know (a newer one's row) still pauses: as the generic `failed`.
    return new Map(
      rows.map((r): [string, Pause] => [r.threadId, r.reason === UNTIL ? { until: r.at } : { reason: (known.has(r.reason) ? r.reason : "failed") as QueuePauseReason }]),
    );
  }).pipe(Effect.orDie);

export const pauseOf = (threadId: string) =>
  Effect.map(pauses(), (all) => all.get(threadId));

export const pause = (threadId: string, pause: Pause) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO queue_pauses (thread_id, reason, at) VALUES (${threadId}, ${"until" in pause ? UNTIL : pause.reason}, ${"until" in pause ? pause.until : new Date().toISOString()})
      ON CONFLICT (thread_id) DO UPDATE SET reason = excluded.reason, at = excluded.at`;
  }).pipe(Effect.orDie);

/** Whether a pause was lifted. */
export const unpause = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`DELETE FROM queue_pauses WHERE thread_id = ${threadId} RETURNING thread_id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/**
 * Boot: no turn runs yet, so a queue still holding messages was waiting on a turn the restart cut
 * (recovery ends it `interrupted`): it pauses, as after a Stop, instead of sending unasked. A pause
 * whose queue is empty is dropped.
 */
export const pauseLeftoverQueues = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM queue_pauses WHERE thread_id NOT IN (SELECT thread_id FROM queued_messages)`;
    const rows = yield* sql`INSERT INTO queue_pauses (thread_id, reason, at)
      SELECT DISTINCT thread_id, 'interrupted', ${new Date().toISOString()} FROM queued_messages WHERE true
      ON CONFLICT (thread_id) DO NOTHING RETURNING thread_id`;
    return rows.length;
  }).pipe(Effect.orDie);
