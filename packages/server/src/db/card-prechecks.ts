import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Pre-review e2e runs (`card_prechecks`, 0060, 2026-12-11): one row per `board_run_e2e` call that
 * started a suite. A card's implement or fix run asks the harness to run the e2e tests its change
 * affects before it goes to review; the Test stage still runs afterwards. The rows count the runs
 * of each card round (`run_id`: the card run whose turn asked; `PRECHECK_RUNS_PER_ROUND`) and give
 * the card's test time in Metrics. Go with their card.
 */

export const CARD_PRECHECKS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS card_prechecks (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('running', 'passed', 'failed', 'incomplete', 'error', 'stopped')),
    slot TEXT,
    run_ms INTEGER,
    failed INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS card_prechecks_card ON card_prechecks (card_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS card_prechecks_run ON card_prechecks (run_id)`,
];

/** Migration `0060_card_prechecks`. Idempotent. */
export const cardPrechecksMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of CARD_PRECHECKS_DDL) yield* sql.unsafe(statement);
});

export type PrecheckOutcome = "passed" | "failed" | "incomplete" | "error" | "stopped";

/** A pre-review run starts (its suite is about to ask for a test slot). */
export const start = (p: { readonly id: string; readonly cardId: string; readonly projectId: string; readonly runId: string; readonly at: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO card_prechecks (id, card_id, project_id, run_id, started_at, outcome)
      VALUES (${p.id}, ${p.cardId}, ${p.projectId}, ${p.runId}, ${p.at}, 'running')`;
  }).pipe(Effect.orDie);

/** Its end: the outcome, and the report's slot, own time and failures when it kept one. */
export const finish = (
  id: string,
  p: {
    readonly at: string;
    readonly outcome: PrecheckOutcome;
    readonly slot: string | null;
    readonly runMs: number | null;
    readonly failed: number | null;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE card_prechecks SET ended_at = ${p.at}, outcome = ${p.outcome}, slot = ${p.slot},
      run_ms = ${p.runMs}, failed = ${p.failed} WHERE id = ${id}`;
  }).pipe(Effect.orDie);

/**
 * How many pre-review runs the card run `runId` (one round) used up: those that judged the change
 * or are judging it. Harness 2026-12-14: a run that errored or was stopped (its turn's time ran
 * out, its card run ended, the app quit) does not count against the round's cap (errored ones have
 * their own, `erroredForRun`).
 */
export const countForRun = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM card_prechecks
      WHERE run_id = ${runId} AND outcome NOT IN ('error', 'stopped')`;
    return Number(rows[0]?.n ?? 0);
  }).pipe(Effect.orDie);

/**
 * How many pre-review runs of the card run `runId` errored: not counted by `countForRun`, but
 * capped on their own (`PRECHECK_ERRORED_RUNS_PER_ROUND`), since an error the change causes (its
 * app crashes at boot) repeats on every call.
 */
export const erroredForRun = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM card_prechecks
      WHERE run_id = ${runId} AND outcome = 'error'`;
    return Number(rows[0]?.n ?? 0);
  }).pipe(Effect.orDie);

/**
 * Rows a server that stopped mid-run left `running`: they never ended (their suite's tree is the
 * boot sweep's), so they are closed as stopped at boot.
 */
export const closeLeftovers = (at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE card_prechecks SET ended_at = ${at}, outcome = 'stopped' WHERE outcome = 'running'`;
  }).pipe(Effect.orDie);
