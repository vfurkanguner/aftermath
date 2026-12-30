import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Bots (`bots/`). A bot is its thread and its row here; the thread's end is its end. What starts it
 * are ordinary scheduled tasks with its `bot_id`, which the Automations list leaves out.
 * `bot_memory.state`: `saved`, or `proposed` until the owner says yes. `bot_log` is what it did, a
 * line a turn, kept by the app. `bot_inbox` is what waits for its turn to be free: what another bot
 * handed over (`chain`: the bots it went through), and the result of work it had done.
 */
export const BOTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '',
    shape TEXT NOT NULL,
    hue INTEGER NOT NULL,
    job TEXT NOT NULL,
    personality TEXT NOT NULL DEFAULT '',
    asks TEXT NOT NULL,
    is_on INTEGER NOT NULL DEFAULT 0,
    setup TEXT NOT NULL,
    timezone TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bot_memory (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    who TEXT NOT NULL,
    at INTEGER NOT NULL,
    state TEXT NOT NULL,
    replaces TEXT NOT NULL DEFAULT '[]'
  )`,
  `CREATE INDEX IF NOT EXISTS bot_memory_bot ON bot_memory (bot_id, at)`,
  `CREATE TABLE IF NOT EXISTS bot_log (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    about TEXT NOT NULL,
    line TEXT NOT NULL,
    said TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bot_log_bot ON bot_log (bot_id, at)`,
  `CREATE TABLE IF NOT EXISTS bot_inbox (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    cause TEXT NOT NULL,
    prompt TEXT NOT NULL,
    chain TEXT NOT NULL
  )`,
];

/** Migration `0117_bot_people`: who a bot is shared with, and what they may have it do (`BOT_CAN`). Idempotent. */
export const botPeopleMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS bot_people (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES remote_accounts(id) ON DELETE CASCADE,
    can TEXT NOT NULL CHECK (can IN ('ask', 'work')),
    added_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, account_id)
  )`);
});

/** Migration `0118_bot_keys`: the owner's sealed keys, the bots each is on for, and what else a bot may use. Idempotent. */
export const botKeysMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS vault_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    sealed TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  )`);
  yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS bot_keys (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL REFERENCES vault_keys(id) ON DELETE CASCADE,
    PRIMARY KEY (bot_id, key_id)
  )`);
  const columns = yield* sql.unsafe<{ name: string }>("PRAGMA table_info(bots)");
  if (!columns.some((c) => c.name === "github")) yield* sql.unsafe("ALTER TABLE bots ADD COLUMN github INTEGER NOT NULL DEFAULT 1");
  if (!columns.some((c) => c.name === "key_wish")) yield* sql.unsafe("ALTER TABLE bots ADD COLUMN key_wish TEXT");
});

/**
 * Migration `0119_bot_covers`: bots that go on in the cloud while their Mac is off (`bots/cover.ts`).
 * On the Mac: `mac_off` (1: it goes on) and `cover_needs` (what keeps it from that). On the cloud
 * host: `cover`, whose copy this is, and `bot_cover_out`, what it did that the Mac has not got yet.
 */
export const botCoversMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS bot_cover_out (id TEXT PRIMARY KEY, mac_id TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)`);
  const columns = yield* sql.unsafe<{ name: string }>("PRAGMA table_info(bots)");
  if (!columns.some((c) => c.name === "mac_off")) yield* sql.unsafe("ALTER TABLE bots ADD COLUMN mac_off INTEGER NOT NULL DEFAULT 0");
  if (!columns.some((c) => c.name === "cover_needs")) yield* sql.unsafe("ALTER TABLE bots ADD COLUMN cover_needs TEXT");
  if (!columns.some((c) => c.name === "cover")) yield* sql.unsafe("ALTER TABLE bots ADD COLUMN cover TEXT");
});

/** Migration `0120_bot_work`: the threads that do a bot's work, until their first turn ends (`bots/service.ts`). */
export const botWorkMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS bot_work (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    chain TEXT NOT NULL
  )`);
});

/** Migration `0116_bots`. Idempotent. */
export const botsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of BOTS_DDL) yield* sql.unsafe(statement);
  const columns = yield* sql.unsafe<{ name: string }>("PRAGMA table_info(scheduled_tasks)");
  if (!columns.some((c) => c.name === "bot_id")) yield* sql.unsafe("ALTER TABLE scheduled_tasks ADD COLUMN bot_id TEXT");
});
