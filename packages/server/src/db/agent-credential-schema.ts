import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Agent account (Settings): how this host's agents authenticate. One row (`id = 1`) once the owner
 * chose. `sealed` is the stored key's fields as JSON, sealed with the host's data key
 * (`auth/sealed.ts`): no plaintext key is ever in this table. `details_json` holds the non-secret
 * fields only (a region, a project id), shown back in Settings. `last_test_json` is the last
 * Test's `{ ok, message, at }`. Times are epoch milliseconds.
 */
export const AGENT_CREDENTIAL_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS agent_credential (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    method TEXT CHECK (method IN ('subscription', 'api-key')),
    provider TEXT CHECK (provider IN ('anthropic', 'bedrock', 'vertex')),
    sealed TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    last_test_json TEXT,
    updated_at INTEGER NOT NULL
  )`,
];

/** Migration `0079_agent_credential`. Idempotent. */
export const agentCredentialMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of AGENT_CREDENTIAL_DDL) yield* sql.unsafe(statement);
});
