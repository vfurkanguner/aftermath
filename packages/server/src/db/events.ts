import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Actor, EventBody, NonNegativeInt, type ThreadEvent } from "@aftermath/contracts";

const AfterRequest = Schema.Struct({ threadId: Schema.String, afterSeq: NonNegativeInt, limit: NonNegativeInt });
const decodeAfterRequest = Schema.decodeUnknownEffect(AfterRequest);
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(EventBody));
const decodeActor = Schema.decodeUnknownSync(Schema.fromJsonString(Actor));

/**
 * MCP Apps (spec 2026-12-07 §3.4): a view's own asks (`app: true`) a previous process left pending,
 * in turns that may long have ended. Boot recovery cancels them.
 */
export const pendingAppRequests = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly threadId: string; readonly turnId: string; readonly requestId: string }>`
      SELECT r.thread_id AS threadId, r.turn_id AS turnId, json_extract(r.body, '$.requestId') AS requestId
      FROM messages r
      WHERE r.type = 'approval-request' AND json_extract(r.body, '$.app') = 1
        AND NOT EXISTS (
          SELECT 1 FROM messages v
          WHERE v.thread_id = r.thread_id AND v.type = 'approval-resolved'
            AND json_extract(v.body, '$.requestId') = json_extract(r.body, '$.requestId'))
      ORDER BY r.thread_id, r.seq`;
  }).pipe(Effect.orDie);

/** The calls of a tool in a thread, by id; `session`: only those since that agent session began. */
export const callsOfTool = (threadId: string, name: string, session?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`
      SELECT json_extract(body, '$.toolCallId') AS id FROM messages
      WHERE thread_id = ${threadId} AND type = 'tool-call' AND json_extract(body, '$.name') = ${name}
        AND seq >= COALESCE((SELECT MIN(seq) FROM messages WHERE thread_id = ${threadId} AND type = 'session' AND json_extract(body, '$.sessionId') = ${session ?? null}), 0)`;
    return rows.map((r) => r.id);
  }).pipe(Effect.orDie);

/**
 * Replay reads one row per event, and a long thread is mostly deltas (a 500-turn thread is about
 * 69k rows, 66k of them deltas). A delta's body is `{type, partId, text, parentToolCallId?}`,
 * written by this server from a decoded `EventBody`, so SQLite extracts its strings and the row skips `JSON.parse`
 * and the schema decode; every other row is decoded in full. Rows come back as arrays (no
 * per-row object), in this column order. `actor` (0019) is null on every row but a remote
 * caller's message, approval answer or stop.
 */
const EVENT_COLUMNS = `seq, turn_id, at, type,
    CASE WHEN type IN ('text-delta', 'reasoning-delta') THEN NULL ELSE body END,
    CASE WHEN type IN ('text-delta', 'reasoning-delta') THEN json_extract(body, '$.partId') END,
    CASE WHEN type IN ('text-delta', 'reasoning-delta') THEN json_extract(body, '$.text') END,
    actor,
    CASE WHEN type IN ('text-delta', 'reasoning-delta') THEN json_extract(body, '$.parentToolCallId') END`;
const AFTER_SQL = `SELECT ${EVENT_COLUMNS} FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`;
/** `+type` keeps SQLite on the primary key: only the thread's end is walked. */
const WORDS_SQL = `SELECT ${EVENT_COLUMNS} FROM messages
  WHERE thread_id = ? AND seq >= ? AND +type IN ('user-message', 'text-delta', 'turns-rewound') ORDER BY seq ASC`;

type AfterRow = readonly [
  seq: unknown,
  turnId: unknown,
  at: unknown,
  type: unknown,
  body: unknown,
  partId: unknown,
  text: unknown,
  actor: unknown,
  parentToolCallId: unknown,
];

const toEvent = (threadId: string, row: AfterRow): ThreadEvent => {
  const [seq, turnId, at, type, body, partId, text, actor, parentToolCallId] = row;
  if (
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    typeof turnId !== "string" ||
    typeof at !== "string"
  ) {
    throw new Error(`messages row ${String(seq)} of thread ${threadId}: malformed seq/turn_id/at`);
  }
  if (type === "text-delta" || type === "reasoning-delta") {
    // The cheap check for the trusted path: the two fields the schema would check are strings.
    if (typeof partId !== "string" || typeof text !== "string") {
      throw new Error(`messages row ${seq} of thread ${threadId}: malformed ${type} body`);
    }
    // A subagent's delta names the tool call that started it (absent on every other delta).
    return typeof parentToolCallId === "string"
      ? { threadId, seq, turnId, at, body: { type, partId, text, parentToolCallId } }
      : { threadId, seq, turnId, at, body: { type, partId, text } };
  }
  const decoded = decodeBody(body);
  return actor === null || actor === undefined
    ? { threadId, seq, turnId, at, body: decoded }
    : { threadId, seq, turnId, at, body: decoded, actor: decodeActor(actor) };
};

/**
 * Assigns `seq = max + 1` and inserts in one transaction, so seqs are gapless per thread. `actor`:
 * the remote account the event is by (remote-access Task 11), stored in its own column.
 */
export const append = (threadId: string, turnId: string, body: EventBody, actor?: Actor, /** When it happened, if not now (on another machine). */ happenedAt?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = happenedAt ?? new Date().toISOString();
    const json = JSON.stringify(body);
    const actorJson = actor === undefined ? null : JSON.stringify(actor);
    const seq = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ next: number }>`
          SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE thread_id = ${threadId}`;
        const next = Number(rows[0]?.next ?? 1);
        yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at, actor)
          VALUES (${threadId}, ${next}, ${turnId}, ${body.type}, ${json}, ${at}, ${actorJson})`;
        return next;
      }),
    );
    const event: ThreadEvent = actor === undefined ? { threadId, seq, turnId, at, body } : { threadId, seq, turnId, at, body, actor };
    return event;
  }).pipe(Effect.orDie);

/**
 * Persisted events with `seq > afterSeq`, in seq order, at most `limit` of them (a page: the
 * caller asks again after the last seq while a page comes back full). A row that does not
 * decode is a defect.
 */
export const after = (threadId: string, afterSeq: number, limit: number) =>
  Effect.gen(function* () {
    const request = yield* decodeAfterRequest({ threadId, afterSeq, limit });
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe(AFTER_SQL, [request.threadId, request.afterSeq, request.limit]).values;
    return yield* Effect.try(() => rows.map((row) => toEvent(request.threadId, row as unknown as AfterRow)));
  }).pipe(Effect.orDie);

/**
 * The words (user messages, replies, rewinds) of the thread's newest `turns` turns, in seq order:
 * what a preview needs, without reading the tool output or the turns before.
 */
export const latestWords = (threadId: string, turns: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const starts = yield* sql<{ first: number }>`
      SELECT MIN(seq) AS first FROM messages INDEXED BY messages_type_thread_turn
      WHERE thread_id = ${threadId} AND type IN ('turn-started', 'user-message')
      GROUP BY turn_id ORDER BY first DESC LIMIT ${turns}`;
    const from = starts.at(-1)?.first;
    if (from === undefined) return [];
    const rows = yield* sql.unsafe(WORDS_SQL, [threadId, from]).values;
    return yield* Effect.try(() => rows.map((row) => toEvent(threadId, row as unknown as AfterRow)));
  }).pipe(Effect.orDie);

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
        -- A thread that moved away: its open turn runs there (this is its read-only copy).
        AND NOT EXISTS (SELECT 1 FROM threads m WHERE m.id = s.thread_id AND m.move_state = 'moved')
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

/**
 * The thread's last turn (the turn of its last stored event) and how it ended: `completed` when it
 * stored a `turn-completed`, `suggested` when it already has a suggestion; null for a thread with
 * no events (AFT-530).
 */
export const lastTurnOf = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ turnId: string }>`
      SELECT turn_id AS turnId FROM messages WHERE thread_id = ${threadId} ORDER BY seq DESC LIMIT 1`;
    const turnId = rows[0]?.turnId;
    if (turnId === undefined) return null;
    const types = yield* sql<{ type: string }>`
      SELECT DISTINCT type FROM messages INDEXED BY messages_type_thread_turn
      WHERE thread_id = ${threadId} AND turn_id = ${turnId}
        AND type IN ('turn-completed', 'turn-failed', 'turn-interrupted', 'suggestion')`;
    const has = (t: string) => types.some((r) => r.type === t);
    return {
      turnId,
      completed: has("turn-completed") && !has("turn-failed") && !has("turn-interrupted"),
      suggested: has("suggestion"),
    };
  }).pipe(Effect.orDie);

/** How many files the owner put back since their last message (`turn-undone`): the agent is told once. */
export const undoneSinceLastMessage = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ files: number | null }>`
      SELECT SUM(json_extract(body, '$.files')) AS files FROM messages INDEXED BY messages_type_thread_turn
      WHERE thread_id = ${threadId} AND type = 'turn-undone'
        AND seq > COALESCE((SELECT MAX(seq) FROM messages WHERE thread_id = ${threadId} AND type = 'user-message'), 0)`;
    return rows[0]?.files ?? 0;
  }).pipe(Effect.orDie);

/**
 * The agent's last reply in a turn: the text of the turn's last top-level text part (a subagent's
 * text names its parent tool call and is left out), or null when the turn wrote none. Read for a
 * finished turn's notification only.
 */
export const lastReplyOfTurn = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ partId: string | null; text: string | null }>`
      SELECT json_extract(body, '$.partId') AS partId, json_extract(body, '$.text') AS text
      FROM messages INDEXED BY messages_type_thread_turn
      WHERE type = 'text-delta' AND thread_id = ${threadId} AND turn_id = ${turnId}
        AND json_extract(body, '$.parentToolCallId') IS NULL
      ORDER BY seq`;
    const last = rows.at(-1)?.partId ?? null;
    if (last === null) return null;
    let text = "";
    for (const row of rows) if (row.partId === last && typeof row.text === "string") text += row.text;
    return text.trim() === "" ? null : text;
  }).pipe(Effect.orDie);

/** How far a turn is, in its own calls of these tools (never a subagent's), oldest first. */
export const callsOfTurn = (threadId: string, turnId: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string; name: string; input: string | null }>`
      SELECT json_extract(body, '$.toolCallId') AS id, json_extract(body, '$.name') AS name, json_extract(body, '$.input') AS input
      FROM messages INDEXED BY messages_type_thread_turn
      WHERE type = 'tool-call' AND thread_id = ${threadId} AND turn_id = ${turnId}
        AND json_extract(body, '$.parentToolCallId') IS NULL AND json_extract(body, '$.name') IN ${sql.in(names)}
      ORDER BY seq`;
    if (rows.length === 0) return [];
    const results = yield* sql<{ id: string }>`
      SELECT json_extract(body, '$.toolCallId') AS id FROM messages INDEXED BY messages_type_thread_turn
      WHERE type = 'tool-result' AND thread_id = ${threadId} AND turn_id = ${turnId}`;
    const done = new Set(results.map((r) => r.id));
    return rows.map((r) => ({ name: r.name, input: readJson(r.input), done: done.has(r.id) }));
  }).pipe(Effect.orDie);

const readJson = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
};

/** How many files a turn changed. */
export const filesChangedInTurn = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ files: number | null; more: number | null }>`
      SELECT json_array_length(body, '$.files') AS files, json_extract(body, '$.more') AS more
      FROM messages INDEXED BY messages_type_thread_turn
      WHERE type = 'turn-changes' AND thread_id = ${threadId} AND turn_id = ${turnId}`;
    return rows.reduce((n, r) => n + (r.files ?? 0) + (r.more ?? 0), 0);
  }).pipe(Effect.orDie);

/** How a turn ended; null while it has not. */
export const endOfTurn = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ type: string; message: string | null }>`
      SELECT type, json_extract(body, '$.message') AS message FROM messages INDEXED BY messages_type_thread_turn
      WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND type IN ('turn-completed', 'turn-failed', 'turn-interrupted')`;
    const failed = rows.find((r) => r.type === "turn-failed");
    if (failed !== undefined) return { how: "failed" as const, message: failed.message };
    if (rows.some((r) => r.type === "turn-interrupted")) return { how: "stopped" as const, message: null };
    return rows.length === 0 ? null : { how: "done" as const, message: null };
  }).pipe(Effect.orDie);

/** Whether the owner said no to a request for approval. */
export const wasDenied = (threadId: string, turnId: string, requestId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ decision: string }>`
      SELECT json_extract(body, '$.decision') AS decision FROM messages INDEXED BY messages_type_thread_turn
      WHERE type = 'approval-resolved' AND thread_id = ${threadId} AND turn_id = ${turnId} AND json_extract(body, '$.requestId') = ${requestId}`;
    return rows[0]?.decision === "deny";
  }).pipe(Effect.orDie);
