import { NOTE_BODY_MAX_CHARS, NoteFailed, NoteRpcs } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as store from "./store.js";

/**
 * Note RPCs (the side panel's Notes tab; the `bookmarks/handlers.ts` pattern). A database error or
 * a defect is `NoteFailed{ reason: "db" }`; logs carry the RPC name only, never a title or body.
 */

const dbFailed = (rpc: string) =>
  Effect.sync(() => console.error(`[server] notes: ${rpc} failed (db)`)).pipe(
    Effect.andThen(Effect.fail(new NoteFailed({ reason: "db" }))),
  );

/** A store call: its SQL error becomes the typed `db` failure. */
const db =
  (rpc: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, NoteFailed, R> =>
    effect.pipe(Effect.catch(() => dbFailed(rpc)));

/** The handler's boundary: a defect is the typed `db` failure too. */
const boundary =
  (rpc: string) =>
  <A, R>(effect: Effect.Effect<A, NoteFailed, R>): Effect.Effect<A, NoteFailed, R> =>
    effect.pipe(Effect.catchDefect(() => dbFailed(rpc)));

const notFound = new NoteFailed({ reason: "not-found" });
const tooLarge = new NoteFailed({ reason: "too-large" });
const archivedNote = new NoteFailed({ reason: "archived" });
const stale = new NoteFailed({ reason: "stale" });

/** The stored note after a write; one that vanished meanwhile is `not-found`. */
const reread = (rpc: string, id: string) =>
  Effect.gen(function* () {
    const note = yield* store.get(id).pipe(db(rpc));
    if (Option.isNone(note)) return yield* notFound;
    return note.value;
  });

export const notesHandlersLayer = NoteRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const provide = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      ListNotes: ({ projectId }) => store.list(projectId).pipe(db("ListNotes"), provide, boundary("ListNotes")),
      CreateNote: ({ projectId, title, body }) =>
        Effect.gen(function* () {
          if (body.length > NOTE_BODY_MAX_CHARS) return yield* tooLarge;
          if (projectId !== null && !(yield* store.projectExists(projectId).pipe(db("CreateNote")))) {
            return yield* notFound;
          }
          const id = yield* store.create(projectId, title, body).pipe(db("CreateNote"));
          return yield* reread("CreateNote", id);
        }).pipe(provide, boundary("CreateNote")),
      UpdateNote: ({ id, title, body, baseUpdatedMs }) =>
        Effect.gen(function* () {
          if (body.length > NOTE_BODY_MAX_CHARS) return yield* tooLarge;
          const outcome = yield* store.update(id, title, body, baseUpdatedMs).pipe(db("UpdateNote"));
          if (outcome === "missing") return yield* notFound;
          // An archived note is read-only until restored, for every client, not only the editor.
          if (outcome === "archived") return yield* archivedNote;
          if (outcome === "stale") return yield* stale;
          return yield* reread("UpdateNote", id);
        }).pipe(provide, boundary("UpdateNote")),
      SetNotePinned: ({ id, pinned }) =>
        Effect.gen(function* () {
          if (!(yield* store.setPinned(id, pinned).pipe(db("SetNotePinned")))) return yield* notFound;
          return yield* reread("SetNotePinned", id);
        }).pipe(provide, boundary("SetNotePinned")),
      SetNoteArchived: ({ id, archived }) =>
        Effect.gen(function* () {
          if (!(yield* store.setArchived(id, archived).pipe(db("SetNoteArchived")))) return yield* notFound;
          return yield* reread("SetNoteArchived", id);
        }).pipe(provide, boundary("SetNoteArchived")),
    };
  }),
);
