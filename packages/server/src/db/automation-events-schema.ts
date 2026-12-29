import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Automations that start when something happens (`automations/`): what a task waits for (`event`,
 * JSON), when that was last looked at (null: never, so what is there already starts nothing) and
 * why it cannot be heard; and everything that came in. An arrival outlives its task, for the
 * thread it started.
 */
export const AUTOMATION_ARRIVALS_DDL = `CREATE TABLE IF NOT EXISTS automation_arrivals (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES scheduled_tasks(id) ON DELETE SET NULL,
    dedupe TEXT NOT NULL,
    state TEXT NOT NULL,
    kind TEXT NOT NULL,
    who TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    place TEXT NOT NULL,
    number INTEGER,
    url TEXT,
    reply TEXT,
    at INTEGER NOT NULL,
    late INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    answered INTEGER NOT NULL DEFAULT 0,
    UNIQUE (task_id, dedupe)
  )`;

/** Migration `0109_automation_events`. Idempotent. */
export const automationEventsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(AUTOMATION_ARRIVALS_DDL);
  yield* sql.unsafe("CREATE INDEX IF NOT EXISTS automation_arrivals_state ON automation_arrivals (state)");
  yield* sql.unsafe("CREATE INDEX IF NOT EXISTS automation_arrivals_run ON automation_arrivals (run_id)");
  yield* sql.unsafe("CREATE INDEX IF NOT EXISTS automation_arrivals_thread ON automation_arrivals (thread_id)");
  const columns = yield* sql.unsafe<{ name: string }>("PRAGMA table_info(scheduled_tasks)");
  for (const [name, type] of [["event", "TEXT"], ["event_seen_at", "INTEGER"], ["event_problem", "TEXT"]] as const) {
    if (!columns.some((c) => c.name === name)) yield* sql.unsafe(`ALTER TABLE scheduled_tasks ADD COLUMN ${name} ${type}`);
  }
});
