import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { EventBody, NonNegativeInt, type ThreadEvent } from "@aftermath/contracts";

const EventRow = Schema.Struct({
  threadId: Schema.String,
  seq: NonNegativeInt,
  turnId: Schema.String,
  at: Schema.String,
  body: Schema.fromJsonString(EventBody),
});

const AfterRequest = Schema.Struct({ threadId: Schema.String, afterSeq: NonNegativeInt });

const afterQuery = SqlSchema.findAll({
  Request: AfterRequest,
  Result: EventRow,
  execute: ({ threadId, afterSeq }) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(
        `SELECT thread_id AS threadId, seq, turn_id AS turnId, at, body
         FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`,
        [threadId, afterSeq],
      )),
});

/** Assigns `seq = max + 1` and inserts in one transaction, so seqs are gapless per thread. */
export const append = (threadId: string, turnId: string, body: EventBody) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = new Date().toISOString();
    const json = JSON.stringify(body);
    const seq = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ next: number }>`
          SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE thread_id = ${threadId}`;
        const next = Number(rows[0]?.next ?? 1);
        yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at)
          VALUES (${threadId}, ${next}, ${turnId}, ${body.type}, ${json}, ${at})`;
        return next;
      }),
    );
    const event: ThreadEvent = { threadId, seq, turnId, at, body };
    return event;
  }).pipe(Effect.orDie);

export const after = (threadId: string, afterSeq: number) =>
  afterQuery({ threadId, afterSeq }).pipe(Effect.orDie);

interface OpenTurn {
  readonly threadId: string;
  readonly turnId: string;
  readonly pendingRequestIds: string[];
}

/**
 * Turns with a `turn-started` and no terminal event, plus their unresolved
 * `approval-request`s. requestIds are unique per thread (so matching resolutions by
 * requestId within a thread is safe). Used on boot to interrupt what a previous process left behind.
 */
export const openTurns = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const open = yield* sql<{ threadId: string; turnId: string }>`
      SELECT s.thread_id AS threadId, s.turn_id AS turnId
      FROM messages s
      WHERE s.type = 'turn-started'
        AND NOT EXISTS (
          SELECT 1 FROM messages t
          WHERE t.thread_id = s.thread_id AND t.turn_id = s.turn_id
            AND t.type IN ('turn-completed', 'turn-failed', 'turn-interrupted'))
      ORDER BY s.thread_id, s.seq`;
    const result: OpenTurn[] = [];
    for (const turn of open) {
      // INDEXED BY hard-fails without migration 0004's index; without it the planner walks the
      // thread's whole primary-key range (thread_id=? alone) once per open turn.
      const pending = yield* sql<{ requestId: string }>`
        SELECT json_extract(r.body, '$.requestId') AS requestId
        FROM messages r INDEXED BY messages_type_thread_turn
        WHERE r.thread_id = ${turn.threadId} AND r.turn_id = ${turn.turnId}
          AND r.type = 'approval-request'
          AND NOT EXISTS (
            SELECT 1 FROM messages v
            WHERE v.thread_id = r.thread_id AND v.type = 'approval-resolved'
              AND json_extract(v.body, '$.requestId') = json_extract(r.body, '$.requestId'))
        ORDER BY r.seq`;
      result.push({ ...turn, pendingRequestIds: pending.map((p) => p.requestId) });
    }
    return result;
  }).pipe(Effect.orDie);
