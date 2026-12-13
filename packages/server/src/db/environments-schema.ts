import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Project environments (cloud spec 2026-12-11, UX decision 2). One row per project that has one; a
 * removed project takes its row with it (the cascade). `runtimes_json` and `vars_json` are plain
 * `{ name: value }` objects. `secrets_sealed_json` is `{ name: { sealed, updatedAt } }`, each value
 * sealed with the host's data key (`auth/sealed.ts`): no plaintext secret is ever in this table.
 * `last_setup_json` is the last setup run's result (`LastSetup`), NULL before the first run. Times
 * are epoch milliseconds.
 */
export const PROJECT_ENVIRONMENTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS project_environments (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    setup_script TEXT NOT NULL DEFAULT '',
    runtimes_json TEXT NOT NULL DEFAULT '{}',
    vars_json TEXT NOT NULL DEFAULT '{}',
    secrets_sealed_json TEXT NOT NULL DEFAULT '{}',
    last_setup_json TEXT,
    updated_at INTEGER NOT NULL
  )`,
];

/** Migration `0067_project_environments`. Idempotent. */
export const projectEnvironmentsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of PROJECT_ENVIRONMENTS_DDL) yield* sql.unsafe(statement);
});
