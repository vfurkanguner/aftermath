import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** Codex accounts' OpenAI API keys, sealed (`accounts/codex-keys.ts` reads and writes them). */
export const API_KEYS_DDL = [
  `CREATE TABLE account_api_keys (
    account_id TEXT PRIMARY KEY NOT NULL,
    sealed TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

export const accountApiKeysMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of API_KEYS_DDL) yield* sql.unsafe(statement);
});
