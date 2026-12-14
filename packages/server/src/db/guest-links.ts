import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Cloud 4c, guest links. `guest_links`: one row per link, for one chat; `token_hash` is the
 * SHA-256 of the link's secret token (the token itself is shown to the owner once), `browser_hash`
 * the SHA-256 of the secret of the browser that opened it first (NULL until then). Times are epoch
 * milliseconds. `guest_messages`: a guest's proposals, `held` until the owner sends or dismisses
 * them. A deleted chat takes its links and their messages with it.
 */
export const GUEST_LINKS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS guest_links (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    browser_hash TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS guest_links_thread ON guest_links(thread_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS guest_messages (
    id TEXT PRIMARY KEY,
    link_id TEXT NOT NULL REFERENCES guest_links(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'sent', 'dismissed'))
  )`,
  `CREATE INDEX IF NOT EXISTS guest_messages_thread ON guest_messages(thread_id, state, created_at)`,
];

/** Migration `0077_guest_links`. Idempotent. */
export const guestLinksMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of GUEST_LINKS_DDL) yield* sql.unsafe(statement);
});
