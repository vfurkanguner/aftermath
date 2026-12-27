import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The owner's own notes on a design's canvas (`artifacts/stickies.ts`), gone with the design; and
 * which of them a link shows: a hash of the notes its copy was made with, null without any.
 */
export const DESIGN_STICKIES_DDL = `CREATE TABLE IF NOT EXISTS design_stickies (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    page TEXT NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    font INTEGER NOT NULL,
    color TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (artifact_id, id)
  )`;

/** Migration `0108_design_stickies`. Idempotent. */
export const designStickiesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(DESIGN_STICKIES_DDL);
  const columns = yield* sql.unsafe<{ name: string }>("PRAGMA table_info(artifact_shares)");
  if (!columns.some((c) => c.name === "notes")) yield* sql.unsafe("ALTER TABLE artifact_shares ADD COLUMN notes TEXT");
});
