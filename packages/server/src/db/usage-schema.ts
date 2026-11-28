/*
 * The usage projection's SQL. Pure strings: the projection is maintained by SQLite triggers on
 * the rows the server writes (`messages`, one row per usage event, `type = 'usage'`), so it never
 * drifts from the thread history and costs no extra statement on the append path.
 *
 * Migration `0005_usage` (`USAGE_DDL`) creates the tables and triggers and only QUEUES the usage
 * rows already stored (an index-only scan). `UsageService` then back-fills the queue in short
 * chunks after boot (`USAGE_BACKFILL_CHUNK`), through the very same row expressions as the
 * trigger, so legacy rows land exactly as live ones would and boot never waits for it.
 */

/** A usage body has detail (cache split and its own cost) when `cacheReadTokens` is present. */
const hasDetail = (row: string) => `json_type(${row}.body, '$.cacheReadTokens') IS NOT NULL`;

/** A model id that names nothing: absent, empty, or the adapter's `"unknown"` placeholder. */
const knownModel = (expr: string) => `NULLIF(NULLIF(${expr}, ''), 'unknown')`;

/** `$.model`, else the turn's `turn-started` model (index `messages_type_thread_turn`), else `'unknown'`. */
const turnModel = (row: string) => `COALESCE(
    ${knownModel(`json_extract(${row}.body, '$.model')`)},
    ${knownModel(`(SELECT json_extract(s.body, '$.model') FROM messages s
      WHERE s.type = 'turn-started' AND s.thread_id = ${row}.thread_id AND s.turn_id = ${row}.turn_id
      LIMIT 1)`)},
    'unknown')`;

/** ISO `at` to Unix milliseconds. */
const atMs = (row: string) =>
  `CAST(ROUND((julianday(${row}.at) - 2440587.5) * 86400000.0) AS INTEGER)`;

/*
 * Column lists come in two versions. `*_V1` is frozen: migration `0005_usage` builds its trigger
 * from it, and that migration still runs on a fresh or old database before `0009_accounts` adds
 * `account_id`. Since 0009 every projected row also carries its thread's account (`t.account_id`,
 * taken the way `agent` is): 0009 re-creates the trigger, and the runtime back-fill, from the
 * account-aware lists.
 */
const TURN_COLUMNS_V1 = `thread_id, seq, turn_id, project_id, agent, model, session_id, at_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, cumulative`;
const TURN_COLUMNS = `${TURN_COLUMNS_V1}, account_id`;

/** One `usage_turns` row from a `messages`-shaped row named `row`; `threads t` must be in scope. */
const turnValuesV1 = (row: string) => `${row}.thread_id, ${row}.seq, ${row}.turn_id, t.project_id, t.agent,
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
const turnValues = (row: string) => `${turnValuesV1(row)}, t.account_id`;

const MODEL_COLUMNS_V1 = `thread_id, seq, model, agent, at_ms, input_tokens, output_tokens, cache_read_tokens, cost_usd`;
const MODEL_COLUMNS = `${MODEL_COLUMNS_V1}, account_id`;

/** Which column lists a projection statement uses: `v1` (0005 only) or `accounts` (0009 on). */
type Columns = "v1" | "accounts";

/** An element's model; a placeholder falls back to the turn's resolved model. */
const elementModel = `COALESCE(${knownModel("json_extract(j.value, '$.model')")}, u.model)`;

/** Per-model costs "add up" to the turn cost within this many dollars (float noise only). */
const COST_SUM_EPSILON_USD = 0.000001;

/**
 * True when every element of `$.models` has a known cost and they sum to the turn's own cost.
 * Otherwise (the SDK's per-model figures disagree with its turn total) every model row of the
 * turn gets a NULL cost, shown as unknown, so By-model never contradicts the tiles.
 */
const modelCostsAddUp = `u.cost_usd IS NOT NULL AND (
    SELECT COUNT(*) = COUNT(json_extract(e.value, '$.costUsd'))
      AND ABS(COALESCE(SUM(json_extract(e.value, '$.costUsd')), 0) - u.cost_usd) <= ${COST_SUM_EPSILON_USD}
    FROM json_each(m.body, '$.models') e)`;

/**
 * `usage_models` rows for the `usage_turns` rows joined to `source m` (a `messages`-shaped table)
 * and matching `filter`: one per model of `$.models` (a repeated model id is summed, never a key
 * conflict that would fail the append), or, when `$.models` is absent or empty, one from the
 * turn's own totals and model. Cache and cost stay NULL on rows without detail, like their turn.
 * A single model carries the turn's own cost.
 */
const modelInserts = (source: string, filter: string, columns: Columns) => {
  const list = columns === "v1" ? MODEL_COLUMNS_V1 : MODEL_COLUMNS;
  const account = columns === "v1" ? "" : ", u.account_id";
  return [
    `INSERT INTO usage_models (${list})
      SELECT u.thread_id, u.seq, ${elementModel}, u.agent, u.at_ms,
        SUM(COALESCE(json_extract(j.value, '$.inputTokens'), 0)),
        SUM(COALESCE(json_extract(j.value, '$.outputTokens'), 0)),
        CASE WHEN u.cache_read_tokens IS NOT NULL
          THEN SUM(COALESCE(json_extract(j.value, '$.cacheReadTokens'), 0)) END,
        CASE
          WHEN u.cache_read_tokens IS NULL THEN NULL
          WHEN json_array_length(m.body, '$.models') = 1 THEN u.cost_usd
          WHEN ${modelCostsAddUp} THEN SUM(json_extract(j.value, '$.costUsd'))
        END${account}
      FROM ${source} m
      JOIN usage_turns u ON u.thread_id = m.thread_id AND u.seq = m.seq,
        json_each(m.body, '$.models') j
      WHERE ${filter}
      GROUP BY u.thread_id, u.seq, ${elementModel}`,
    `INSERT INTO usage_models (${list})
      SELECT u.thread_id, u.seq, u.model, u.agent, u.at_ms,
        u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cost_usd${account}
      FROM ${source} m
      JOIN usage_turns u ON u.thread_id = m.thread_id AND u.seq = m.seq
      WHERE ${filter} AND COALESCE(json_array_length(m.body, '$.models'), 0) = 0`,
  ];
};

/** The trigger that projects each stored usage row into `usage_turns` and `usage_models`. */
const messagesUsageTrigger = (columns: Columns) => `CREATE TRIGGER messages_usage_ai AFTER INSERT ON messages
  WHEN NEW.type = 'usage' BEGIN
    INSERT INTO usage_turns (${columns === "v1" ? TURN_COLUMNS_V1 : TURN_COLUMNS})
      SELECT ${columns === "v1" ? turnValuesV1("NEW") : turnValues("NEW")}
      FROM threads t WHERE t.id = NEW.thread_id;
    ${modelInserts("messages", "m.thread_id = NEW.thread_id AND m.seq = NEW.seq", columns).join(";\n    ")};
  END`;

/** Migration `0005_usage`, in order. Every range read of `db/usage.ts` is served by a covering index. */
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
  // The `messages` rowids of usage rows stored before this migration, not yet projected.
  `CREATE TABLE usage_backfill_queue (msg_rowid INTEGER PRIMARY KEY)`,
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
  messagesUsageTrigger("v1"),
  // In the same transaction as the trigger: every usage row is either queued here or projected
  // by the trigger, never both, never neither. Index-only (`messages_type_thread_turn` carries
  // the rowid): measured 68–95 ms at 2 M `messages` rows, 100 k of them usage rows.
  `INSERT INTO usage_backfill_queue (msg_rowid) SELECT rowid FROM messages WHERE type = 'usage'`,
];

/** True when another row of `NEW`'s turn is already stored (`usage_turns_turn`). */
const otherRowOfTurn = (extra = "") => `EXISTS (SELECT 1 FROM usage_turns x
      WHERE x.thread_id = NEW.thread_id AND x.turn_id = NEW.turn_id AND x.seq <> NEW.seq${extra})`;

/**
 * Migration `0007_usage_turns`: `turns` counts DISTINCT turns. A turn whose failed resume attempt
 * also stored usage has two `usage_turns` rows; it is one turn, and unknown-cost once when either
 * row's cost is unknown (the footnote merges both rows the same way). The tiles' covering index
 * gains `turn_id` (their `COUNT(DISTINCT turn_id)` stays index-only), By-model's gains the row
 * key it joins `usage_turns` on, `thread_usage`'s trigger
 * counts a turn on its first row only, and `thread_usage` is rebuilt from `usage_turns`.
 */
export const USAGE_TURNS_DDL: ReadonlyArray<string> = [
  `DROP INDEX usage_turns_at`,
  `CREATE INDEX usage_turns_at ON usage_turns(at_ms, project_id, thread_id, turn_id, input_tokens, output_tokens, cache_read_tokens, cost_usd)`,
  // By-model reads its turn id from the turn's row: the model rows' key rides in the index.
  `DROP INDEX usage_models_at`,
  `CREATE INDEX usage_models_at ON usage_models(at_ms, agent, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, thread_id, seq)`,
  // The trigger's "another row of this turn" lookup.
  `CREATE INDEX usage_turns_turn ON usage_turns(thread_id, turn_id, cost_usd)`,
  `DROP TRIGGER usage_turns_ai`,
  `CREATE TRIGGER usage_turns_ai AFTER INSERT ON usage_turns BEGIN
    INSERT INTO thread_usage (thread_id, turns, input_tokens, output_tokens, cache_read_tokens,
      cache_known_input_tokens, cost_usd, unknown_cost_turns)
    VALUES (NEW.thread_id,
      CASE WHEN ${otherRowOfTurn()} THEN 0 ELSE 1 END,
      NEW.input_tokens, NEW.output_tokens, COALESCE(NEW.cache_read_tokens, 0),
      CASE WHEN NEW.cache_read_tokens IS NULL THEN 0 ELSE NEW.input_tokens END,
      NEW.cost_usd,
      CASE WHEN NEW.cost_usd IS NULL AND NOT ${otherRowOfTurn(" AND x.cost_usd IS NULL")} THEN 1 ELSE 0 END)
    ON CONFLICT(thread_id) DO UPDATE SET
      turns = turns + excluded.turns,
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
      cache_known_input_tokens = cache_known_input_tokens + excluded.cache_known_input_tokens,
      cost_usd = CASE WHEN excluded.cost_usd IS NULL THEN cost_usd
        ELSE COALESCE(cost_usd, 0) + excluded.cost_usd END,
      unknown_cost_turns = unknown_cost_turns + excluded.unknown_cost_turns;
  END`,
  `DELETE FROM thread_usage`,
  `INSERT INTO thread_usage (thread_id, turns, input_tokens, output_tokens, cache_read_tokens,
      cache_known_input_tokens, cost_usd, unknown_cost_turns)
    SELECT thread_id, COUNT(DISTINCT turn_id), SUM(input_tokens), SUM(output_tokens),
      SUM(COALESCE(cache_read_tokens, 0)),
      SUM(CASE WHEN cache_read_tokens IS NULL THEN 0 ELSE input_tokens END),
      SUM(cost_usd), COUNT(DISTINCT CASE WHEN cost_usd IS NULL THEN turn_id END)
    FROM usage_turns GROUP BY thread_id`,
];

/**
 * Migration `0009_accounts`, the usage part: `usage_turns` and `usage_models` gain `account_id`
 * (no `REFERENCES`: SQLite refuses an added column with a foreign key while foreign keys are on,
 * and an account is never hard-deleted), existing rows get the default account, and the stored
 * trigger is re-created from the account-aware column lists (a trigger already stored in a
 * database keeps its old text until dropped). Each account index is `(account_id, <the
 * unfiltered covering index's exact columns>)`, so a read filtered to one account stays
 * index-only, `turn_id` (distinct turns) and the model rows' key included.
 */
export const USAGE_ACCOUNTS_DDL: ReadonlyArray<string> = [
  `ALTER TABLE usage_turns ADD COLUMN account_id TEXT NOT NULL DEFAULT 'claude-default'`,
  `ALTER TABLE usage_models ADD COLUMN account_id TEXT NOT NULL DEFAULT 'claude-default'`,
  `CREATE INDEX usage_turns_account_at ON usage_turns(account_id, at_ms, project_id, thread_id, turn_id, input_tokens, output_tokens, cache_read_tokens, cost_usd)`,
  `CREATE INDEX usage_models_account_at ON usage_models(account_id, at_ms, agent, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, thread_id, seq)`,
  `DROP TRIGGER messages_usage_ai`,
  messagesUsageTrigger("accounts"),
];

/** Usage rows projected per back-fill transaction (each one holds the connection briefly). */
export const USAGE_BACKFILL_CHUNK = 32;

/**
 * One back-fill chunk, run inside one transaction. Each statement takes the chunk size as its
 * only parameter where it has a `?`. The chunk's rows are read from `messages` ONCE into a temp
 * table (random page reads dominate the cost), skipping any row already projected (defensive:
 * a reused rowid); the projection then reads the temp table. Finally the chunk leaves the queue.
 */
export const USAGE_BACKFILL_STEP: ReadonlyArray<{ readonly sql: string; readonly chunkParam: boolean }> = [
  {
    sql: `CREATE TEMP TABLE IF NOT EXISTS usage_src (thread_id TEXT, seq INTEGER, turn_id TEXT, at TEXT, body TEXT)`,
    chunkParam: false,
  },
  { sql: `DELETE FROM temp.usage_src`, chunkParam: false },
  {
    sql: `INSERT INTO temp.usage_src (thread_id, seq, turn_id, at, body)
      SELECT m.thread_id, m.seq, m.turn_id, m.at, m.body FROM messages m
      WHERE m.rowid IN (SELECT msg_rowid FROM usage_backfill_queue ORDER BY msg_rowid LIMIT ?)
        AND m.type = 'usage'
        AND NOT EXISTS (SELECT 1 FROM usage_turns x WHERE x.thread_id = m.thread_id AND x.seq = m.seq)`,
    chunkParam: true,
  },
  {
    sql: `INSERT INTO usage_turns (${TURN_COLUMNS})
      SELECT ${turnValues("m")}
      FROM temp.usage_src m JOIN threads t ON t.id = m.thread_id
      ORDER BY m.thread_id, m.seq`,
    chunkParam: false,
  },
  ...modelInserts("temp.usage_src", "1", "accounts").map((sql) => ({ sql, chunkParam: false })),
  {
    sql: `DELETE FROM usage_backfill_queue
      WHERE msg_rowid IN (SELECT msg_rowid FROM usage_backfill_queue ORDER BY msg_rowid LIMIT ?)`,
    chunkParam: true,
  },
];

/**
 * A chunk that keeps failing (poison): its turns are stored as placeholders with zero tokens and
 * an unknown cost (so every total reads as partial, never as complete), then it leaves the queue.
 * `?` is the chunk size in both statements.
 */
export const USAGE_BACKFILL_SKIP: ReadonlyArray<string> = [
  `INSERT OR IGNORE INTO usage_turns (thread_id, seq, turn_id, project_id, agent, model, at_ms,
      input_tokens, output_tokens, account_id)
    SELECT m.thread_id, m.seq, m.turn_id, t.project_id, t.agent, 'unknown', COALESCE(${atMs("m")}, 0), 0, 0,
      t.account_id
    FROM messages m JOIN threads t ON t.id = m.thread_id
    WHERE m.rowid IN (SELECT msg_rowid FROM usage_backfill_queue ORDER BY msg_rowid LIMIT ?)
      AND m.type = 'usage'`,
  `DELETE FROM usage_backfill_queue
    WHERE msg_rowid IN (SELECT msg_rowid FROM usage_backfill_queue ORDER BY msg_rowid LIMIT ?)`,
];

export const USAGE_BACKFILL_PENDING = `SELECT EXISTS (SELECT 1 FROM usage_backfill_queue) AS pending`;
export const USAGE_BACKFILL_CLEANUP = `DROP TABLE IF EXISTS temp.usage_src`;
