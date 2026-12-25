import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Artifacts shared by link: the share's id and address, and what it shows (`version`, and
 * `updated_at` of the artifact then). No foreign key on purpose: a removed project takes its
 * artifacts with it, and these rows are how their links are still found and ended (`sweep`).
 */
export const ARTIFACT_SHARES_DDL = `CREATE TABLE IF NOT EXISTS artifact_shares (
    artifact_id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    url TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;

/** Migration `0100_artifact_shares`. Idempotent. */
export const artifactSharesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(ARTIFACT_SHARES_DDL);
});
