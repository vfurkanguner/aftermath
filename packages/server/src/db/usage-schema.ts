/*
 * The usage projection's DDL, run once by migration `0005_usage`. Pure strings: the projection
 * is maintained by SQLite triggers on the rows the server writes (`messages`, one row per usage
 * event, `type = 'usage'`), so it never drifts from the thread history and costs no extra
 * statement on the append path. The back-fill runs the very same row expressions over every
 * existing usage row, so legacy rows land exactly as live ones would.
 */

/** A usage body has detail (cache split and its own cost) when `cacheReadTokens` is present. */
const hasDetail = (row: string) => `json_type(${row}.body, '$.cacheReadTokens') IS NOT NULL`;

/** `$.model`, else the turn's `turn-started` model (index `messages_type_thread_turn`), else `'unknown'`. */
const turnModel = (row: string) => `COALESCE(
    NULLIF(json_extract(${row}.body, '$.model'), ''),
    NULLIF((SELECT json_extract(s.body, '$.model') FROM messages s
      WHERE s.type = 'turn-started' AND s.thread_id = ${row}.thread_id AND s.turn_id = ${row}.turn_id
      LIMIT 1), ''),
    'unknown')`;

/** ISO `at` to Unix milliseconds. */
const atMs = (row: string) =>
  `CAST(ROUND((julianday(${row}.at) - 2440587.5) * 86400000.0) AS INTEGER)`;

const TURN_COLUMNS = `thread_id, seq, turn_id, project_id, agent, model, session_id, at_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, cumulative`;

/** One `usage_turns` row from a `messages` row named `row`; `threads t` must be in scope. */
const turnValues = (row: string) => `${row}.thread_id, ${row}.seq, ${row}.turn_id, t.project_id, t.agent,
  ${turnModel(row)},
  json_extract(${row}.body, '$.cumulative.sessionId'),
  ${atMs(row)},
  COALESCE(json_extract(${row}.body, '$.inputTokens'), 0),
  COALESCE(json_extract(${row}.body, '$.outputTokens'), 0),
  CASE WHEN ${hasDetail(row)} THEN json_extract(${row}.body, '$.cacheReadTokens') END,
  CASE WHEN ${hasDetail(row)} THEN COALESCE(json_extract(${row}.body, '$.cacheCreationTokens'), 0) END,
  CASE WHEN ${hasDetail(row)} THEN json_extract(${row}.body, '$.costUsd') END,
  json_extract(${row}.body, '$.durationMs'),
  json_extract(${row}.body, '$.cumulative')`;

const MODEL_COLUMNS = `thread_id, seq, model, agent, at_ms, input_tokens, output_tokens, cache_read_tokens, cost_usd`;

const elementModel = `COALESCE(NULLIF(json_extract(j.value, '$.model'), ''), 'unknown')`;

/**
 * `usage_models` rows for the `usage_turns` rows matching `filter` (aliases `u` and `m`): one per
 * model of `$.models` (a repeated model id is summed, never a key conflict that would fail the
 * append), or, when `$.models` is absent or empty, one from the turn's own totals and model.
 * Cache and cost stay NULL on rows without detail, like their turn.
 */
const modelInserts = (filter: string) => [
  `INSERT INTO usage_models (${MODEL_COLUMNS})
    SELECT u.thread_id, u.seq, ${elementModel}, u.agent, u.at_ms,
      SUM(COALESCE(json_extract(j.value, '$.inputTokens'), 0)),
      SUM(COALESCE(json_extract(j.value, '$.outputTokens'), 0)),
      CASE WHEN u.cache_read_tokens IS NOT NULL
        THEN SUM(COALESCE(json_extract(j.value, '$.cacheReadTokens'), 0)) END,
      CASE WHEN u.cache_read_tokens IS NOT NULL
        AND COUNT(json_extract(j.value, '$.costUsd')) = COUNT(*)
        THEN SUM(json_extract(j.value, '$.costUsd')) END
    FROM usage_turns u
    JOIN messages m ON m.thread_id = u.thread_id AND m.seq = u.seq,
      json_each(m.body, '$.models') j
    WHERE ${filter}
    GROUP BY u.thread_id, u.seq, ${elementModel}`,
  `INSERT INTO usage_models (${MODEL_COLUMNS})
    SELECT u.thread_id, u.seq, u.model, u.agent, u.at_ms,
      u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cost_usd
    FROM usage_turns u
    JOIN messages m ON m.thread_id = u.thread_id AND m.seq = u.seq
    WHERE ${filter} AND COALESCE(json_array_length(m.body, '$.models'), 0) = 0`,
];

const NEW_ROW = "u.thread_id = NEW.thread_id AND u.seq = NEW.seq";

/** In order. Every range query of `db/usage.ts` is served by a covering index below. */
export const USAGE_DDL: ReadonlyArray<string> = [
  `CREATE TABLE usage_turns (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    session_id TEXT,
    at_ms INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER,
    cache_creation_tokens INTEGER,
    cost_usd REAL,
    duration_ms INTEGER,
    cumulative TEXT,
    PRIMARY KEY (thread_id, seq)
  )`,
  `CREATE INDEX usage_turns_at ON usage_turns(at_ms, project_id, thread_id, input_tokens, output_tokens, cache_read_tokens, cost_usd)`,
  // `baselineFor`: the latest snapshot of one session of one thread.
  `CREATE INDEX usage_turns_session ON usage_turns(thread_id, session_id, seq)`,
  `CREATE TABLE usage_models (
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    model TEXT NOT NULL,
    agent TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER,
    cost_usd REAL,
    PRIMARY KEY (thread_id, seq, model),
    FOREIGN KEY (thread_id, seq) REFERENCES usage_turns(thread_id, seq) ON DELETE CASCADE
  )`,
  `CREATE INDEX usage_models_at ON usage_models(at_ms, agent, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)`,
  `CREATE TABLE thread_usage (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    turns INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_known_input_tokens INTEGER NOT NULL,
    cost_usd REAL,
    unknown_cost_turns INTEGER NOT NULL
  )`,
  `CREATE TABLE rate_limits (
    agent TEXT NOT NULL,
    "window" TEXT NOT NULL,
    status TEXT NOT NULL,
    used_pct REAL,
    resets_at TEXT,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (agent, "window")
  )`,
  // `cost_usd` stays NULL while every turn's cost is unknown; known costs are summed.
  `CREATE TRIGGER usage_turns_ai AFTER INSERT ON usage_turns BEGIN
    INSERT INTO thread_usage (thread_id, turns, input_tokens, output_tokens, cache_read_tokens,
      cache_known_input_tokens, cost_usd, unknown_cost_turns)
    VALUES (NEW.thread_id, 1, NEW.input_tokens, NEW.output_tokens, COALESCE(NEW.cache_read_tokens, 0),
      CASE WHEN NEW.cache_read_tokens IS NULL THEN 0 ELSE NEW.input_tokens END,
      NEW.cost_usd, CASE WHEN NEW.cost_usd IS NULL THEN 1 ELSE 0 END)
    ON CONFLICT(thread_id) DO UPDATE SET
      turns = turns + 1,
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
      cache_known_input_tokens = cache_known_input_tokens + excluded.cache_known_input_tokens,
      cost_usd = CASE WHEN excluded.cost_usd IS NULL THEN cost_usd
        ELSE COALESCE(cost_usd, 0) + excluded.cost_usd END,
      unknown_cost_turns = unknown_cost_turns + excluded.unknown_cost_turns;
  END`,
  // Back-fill: every usage row already stored, in seq order, through the same expressions.
  `INSERT INTO usage_turns (${TURN_COLUMNS})
    SELECT ${turnValues("m")}
    FROM messages m JOIN threads t ON t.id = m.thread_id
    WHERE m.type = 'usage'
    ORDER BY m.thread_id, m.seq`,
  ...modelInserts("1"),
  `CREATE TRIGGER messages_usage_ai AFTER INSERT ON messages WHEN NEW.type = 'usage' BEGIN
    INSERT INTO usage_turns (${TURN_COLUMNS})
      SELECT ${turnValues("NEW")}
      FROM threads t WHERE t.id = NEW.thread_id;
    ${modelInserts(NEW_ROW).join(";\n    ")};
  END`,
];
