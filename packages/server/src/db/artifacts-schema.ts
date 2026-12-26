import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Artifacts: one row per artifact and one per published version; a version's files sit in the data
 * folder (`artifacts/<id>/v<version>/`, `artifacts/service.ts`). A removed project takes its
 * artifacts with it (the cascade; the boot sweep then removes their folders); a deleted chat leaves
 * them, with `thread_id` NULL. `version` is the newest one's number. Times are epoch milliseconds.
 */
export const ARTIFACTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    agent TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS artifacts_project_updated ON artifacts(project_id, updated_at)`,
  // The foreign key's own lookup when a chat is deleted.
  `CREATE INDEX IF NOT EXISTS artifacts_thread ON artifacts(thread_id)`,
  `CREATE TABLE IF NOT EXISTS artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    note TEXT NOT NULL,
    agent TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version)
  )`,
];

/** Migration `0098_artifacts`. Idempotent. */
export const artifactsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of ARTIFACTS_DDL) yield* sql.unsafe(statement);
});
