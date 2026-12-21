import { Cause, Duration, Effect, Exit, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { atMsSql, stripMarkers } from "../db/search-schema.js";

/** Queued turns built per transaction: short enough that an append never waits long for the lock. */
export const SEARCH_INDEX_CHUNK = 32;
/** A turn entry's body is cut to this many characters (prompt, blank line, assistant text). */
export const SEARCH_TURN_BODY_MAX_CHARS = 32_768;

/** Tries per turn on the row-by-row pass before it is dropped (usage's `BACKFILL_ATTEMPTS`). */
export const SEARCH_TURN_ATTEMPTS = 3;
/** First backoff of that pass; it doubles per retry (50 ms, then 100 ms), bounded by the attempts. */
const SEARCH_TURN_RETRY_MS = 50;

/** Between the prompt and the reply, and between two text parts of the reply. */
const PART_SEPARATOR = "\n\n";

type Row = Readonly<Record<string, unknown>>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The head of the queue (primary-key order). */
const HEAD = `SELECT thread_id, turn_id FROM search_queue LIMIT ?`;

/**
 * One turn's material, every read through `messages_type_thread_turn`: its first user message,
 * its `text-delta` texts (each part's deltas in `seq` order, parts in order of their first delta,
 * joined by a blank line) and the time of its last indexed or terminal event. Never tool input or
 * output, reasoning, approvals or attachments. `project_id` is NULL when the thread is gone.
 */
const TURN = `SELECT
    (SELECT project_id FROM threads WHERE id = ?1) AS project_id,
    (SELECT json_extract(body, '$.text') FROM messages
      WHERE type = 'user-message' AND thread_id = ?1 AND turn_id = ?2 ORDER BY seq LIMIT 1) AS prompt,
    (SELECT group_concat(part_text, ?3 ORDER BY first_seq) FROM (
      SELECT group_concat(json_extract(body, '$.text'), '' ORDER BY seq) AS part_text, min(seq) AS first_seq
      FROM messages
      WHERE type = 'text-delta' AND thread_id = ?1 AND turn_id = ?2
      GROUP BY json_extract(body, '$.partId'))) AS reply,
    (SELECT ${atMsSql("max(at)")} FROM messages
      WHERE type IN ('user-message', 'text-delta', 'turn-completed', 'turn-failed', 'turn-interrupted')
        AND thread_id = ?1 AND turn_id = ?2) AS at_ms`;

const UPSERT = `INSERT INTO search_entries (kind, ref_id, project_id, thread_id, turn_id, at_ms, title, body)
  VALUES ('turn', ?, ?, ?, ?, ?, '', ?)
  ON CONFLICT(kind, ref_id) DO UPDATE SET body = excluded.body, at_ms = excluded.at_ms`;
const DROP_ENTRY = `DELETE FROM search_entries WHERE kind = 'turn' AND ref_id = ?`;
const DEQUEUE = `DELETE FROM search_queue WHERE thread_id = ? AND turn_id = ?`;

/** A turn entry's `ref_id`. */
export const turnRefId = (threadId: string, turnId: string): string => `${threadId}:${turnId}`;

/** Prompt, blank line, reply; markers stripped; cut to `SEARCH_TURN_BODY_MAX_CHARS`. */
const turnBody = (prompt: string, reply: string): string => {
  const joined = prompt !== "" && reply !== "" ? `${prompt}${PART_SEPARATOR}${reply}` : prompt + reply;
  const cleaned = stripMarkers(joined);
  if (cleaned.length <= SEARCH_TURN_BODY_MAX_CHARS) return cleaned;
  let cp = 0;
  let i = 0;
  while (i < cleaned.length && cp < SEARCH_TURN_BODY_MAX_CHARS) {
    const code = cleaned.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff && i + 1 < cleaned.length ? 2 : 1;
    cp += 1;
  }
  return i >= cleaned.length ? cleaned : cleaned.slice(0, i);
};

/** Builds `head`'s queued turns into `turn` entries and dequeues them, in the caller's transaction. */
const indexTurns = (head: ReadonlyArray<Row>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const queued of head) {
      const threadId = str(queued.thread_id);
      const turnId = str(queued.turn_id);
      const rows = yield* sql.unsafe<Row>(TURN, [threadId, turnId, PART_SEPARATOR]);
      const turn = rows[0];
      const projectId = turn?.project_id;
      if (turn !== undefined && typeof projectId === "string") {
        const body = turnBody(str(turn.prompt), str(turn.reply));
        const refId = turnRefId(threadId, turnId);
        if (body === "") {
          yield* sql.unsafe(DROP_ENTRY, [refId]);
        } else {
          const atMs = turn.at_ms === null || turn.at_ms === undefined ? null : Number(turn.at_ms);
          yield* sql.unsafe(UPSERT, [refId, projectId, threadId, turnId, atMs, body]);
        }
      }
      yield* sql.unsafe(DEQUEUE, [threadId, turnId]);
    }
  });

/**
 * Builds up to `SEARCH_INDEX_CHUNK` queued turns into `turn` entries and removes them from the
 * queue, in one transaction. A queued turn whose thread is gone is only dequeued; a turn with no
 * text has its entry removed. Returns how many queue rows it took (0: the queue is empty).
 */
export const indexChunk = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const head = yield* sql.unsafe<Row>(HEAD, [SEARCH_INDEX_CHUNK]);
        yield* indexTurns(head);
        return head.length;
      }),
    );
  });

/**
 * After a failed chunk (usage's skip-poison pattern): the same head is re-built one turn per
 * transaction, each tried `SEARCH_TURN_ATTEMPTS` times with backoff, and a turn that still
 * fails is dequeued and counted (its next terminal
 * event queues it again). Returns `{ skipped, cleared }`: `cleared` is false when a failing turn
 * could not even be dequeued (the database is down), and the drain then stops.
 */
export const skipPoisonChunk = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const head = yield* sql.unsafe<Row>(HEAD, [SEARCH_INDEX_CHUNK]);
    let skipped = 0;
    let cleared = true;
    for (const queued of head) {
      // Retried inside this drain with a finite backoff: a transient error (busy, disk) does not
      // drop the turn; nothing waits or polls once the drain ends.
      const built = yield* Effect.exit(
        sql.withTransaction(indexTurns([queued])).pipe(
          Effect.retry({
            times: SEARCH_TURN_ATTEMPTS - 1,
            schedule: Schedule.exponential(Duration.millis(SEARCH_TURN_RETRY_MS)),
          }),
        ),
      );
      if (Exit.isSuccess(built)) continue;
      if (Cause.hasInterruptsOnly(built.cause)) return yield* Effect.interrupt;
      const dropped = yield* Effect.exit(sql.unsafe(DEQUEUE, [str(queued.thread_id), str(queued.turn_id)]));
      if (Exit.isSuccess(dropped)) skipped += 1;
      else cleared = false;
    }
    return { skipped, cleared };
  });

/** Turns still queued for indexing. */
export const queuePending = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`SELECT COUNT(*) AS n FROM search_queue`);
    return Number(rows[0]?.n ?? 0);
  });
