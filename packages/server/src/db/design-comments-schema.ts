import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Comments on a design: one row per comment, pinned to a place in a screen, and one per message
 * under it (the first is the comment). `design_followers` holds the agent that follows a design's
 * comments when it is not its chat's own. All go with the design. Times are epoch milliseconds.
 */
export const DESIGN_COMMENTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS design_followers (
    artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
    follower TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS design_comments (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    screen_id TEXT NOT NULL,
    screen_name TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    target TEXT,
    sent INTEGER NOT NULL DEFAULT 0,
    resolved INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS design_comments_number ON design_comments(artifact_id, number)`,
  `CREATE TABLE IF NOT EXISTS design_comment_messages (
    id TEXT PRIMARY KEY,
    comment_id TEXT NOT NULL REFERENCES design_comments(id) ON DELETE CASCADE,
    agent TEXT,
    text TEXT NOT NULL,
    version INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS design_comment_messages_comment ON design_comment_messages(comment_id)`,
];

/** Migration `0099_design_comments`. Idempotent. */
export const designCommentsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of DESIGN_COMMENTS_DDL) yield* sql.unsafe(statement);
});
