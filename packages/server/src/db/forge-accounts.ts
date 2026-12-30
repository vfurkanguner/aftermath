import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** The owner's accounts where repositories live besides GitHub; `sealed`: what is sent to sign in (`git/forge/accounts.ts`). */
export const forgeAccountsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE forge_accounts (
    host TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    base TEXT NOT NULL,
    login TEXT NOT NULL,
    sealed TEXT NOT NULL,
    added_at INTEGER NOT NULL
  )`;
});
