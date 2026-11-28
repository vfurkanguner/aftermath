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
          // One transaction: a thread deleted between the check and the insert cannot leave a
          // row its trigger has already passed.
          const stored = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                if (!(yield* store.turnExists(threadId, turnId))) return false;
                yield* store.set(threadId, turnId);
                return true;
              }),
            )
            .pipe(db("SetBookmark"));
          if (!stored) return yield* new BookmarkFailed({ reason: "unknown-turn" });
          return { on: true };
        }).pipe(provide, boundary("SetBookmark")),
    };
  }),
);
