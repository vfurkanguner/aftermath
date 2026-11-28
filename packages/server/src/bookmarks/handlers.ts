import { BookmarkFailed, BookmarkRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as store from "./store.js";

/**
 * Bookmark RPCs (phase 10, the `accounts/handlers.ts` pattern). Typed over `BookmarkRpcs` alone,
 * so this layer builds before the group is merged into `AftermathRpcs`; T11's commit B merges both
 * at once. A database error or a defect is `BookmarkFailed{ reason: "db" }`; logs carry the RPC
 * name only, never an id or text.
 */

const dbFailed = (rpc: string) =>
  Effect.sync(() => console.error(`[server] bookmarks: ${rpc} failed (db)`)).pipe(
    Effect.andThen(Effect.fail(new BookmarkFailed({ reason: "db" }))),
  );

/** A store call: its SQL error becomes the typed `db` failure. */
const db =
  (rpc: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, BookmarkFailed, R> =>
    effect.pipe(Effect.catch(() => dbFailed(rpc)));

/** The handler's boundary: a defect is the typed `db` failure too. */
const boundary =
  (rpc: string) =>
  <A, R>(effect: Effect.Effect<A, BookmarkFailed, R>): Effect.Effect<A, BookmarkFailed, R> =>
    effect.pipe(Effect.catchDefect(() => dbFailed(rpc)));

export const bookmarksHandlersLayer = BookmarkRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const provide = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      ListBookmarks: ({ threadId }) =>
        store.list(threadId).pipe(db("ListBookmarks"), provide, boundary("ListBookmarks")),
      SetBookmark: ({ threadId, turnId, on }) =>
        Effect.gen(function* () {
          if (!on) {
            yield* store.remove(threadId, turnId).pipe(db("SetBookmark"));
            return { on: false };
          }
          const exists = yield* store.turnExists(threadId, turnId).pipe(db("SetBookmark"));
          if (!exists) return yield* new BookmarkFailed({ reason: "unknown-turn" });
          yield* store.set(threadId, turnId).pipe(db("SetBookmark"));
          return { on: true };
        }).pipe(provide, boundary("SetBookmark")),
    };
  }),
);
