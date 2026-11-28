import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Turn bookmarks (phase 10, spec §11.7). One row per bookmarked `(thread, turn)`; `WITHOUT ROWID`
 * because the primary key is the only lookup a thread's rail makes. No foreign key to `messages`
 * (a turn has many rows there): `SetBookmark` checks the turn exists before it writes. A thread
 * deletion removes its bookmarks in the same transaction, through the trigger, so no list made
 * after the delete can show them.
 */
export const BOOKMARKS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE bookmarks (
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (thread_id, turn_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX bookmarks_created ON bookmarks(created_ms)`,
  `CREATE TRIGGER bookmarks_thread_deleted AFTER DELETE ON threads BEGIN
    DELETE FROM bookmarks WHERE thread_id = OLD.id;
  END`,
];

/** Migration `0011_bookmarks` (registered in `migrations.ts` after T1's `0010_search`). */
export const bookmarksMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of BOOKMARKS_DDL) yield* sql.unsafe(statement);
});
