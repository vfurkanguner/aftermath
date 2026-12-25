import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/*
 * Notes (owner request 2026-12-10, the side panel's Notes tab): markdown notes kept in Aftermath's
 * database, never in the repo. A note belongs to one project, or to no project ("Global",
 * `projectId: null`). Pinned notes list first; a deleted note is archived (restorable), like a card.
 * An owner chat's agent reads and writes the notes of its project and the Global ones
 * (`aftermath-notes`, 2026-12-25); the composer's `@` attaches one to a message as text. Browser-safe: Schema and RPC definitions only.
 */

/** Longest note title, in characters (the server trims and cuts a longer one). */
export const NOTE_TITLE_MAX_CHARS = 200;
/** Largest note body, in UTF-16 code units (about 1 MB): a save past it is refused. */
export const NOTE_BODY_MAX_CHARS = 1_000_000;

/**
 * Why a note call failed: the database, a note that does not exist, a body past the cap, an edit
 * of an archived note (read-only until restored), or an edit based on an older version than the
 * stored one (another window changed it since).
 */
export const NOTE_FAILURE_REASONS = ["db", "not-found", "too-large", "archived", "stale"] as const;
export type NoteFailureReason = (typeof NOTE_FAILURE_REASONS)[number];

export const Note = Schema.Struct({
  id: Schema.String,
  /** `null`: a Global note (no project). */
  projectId: Schema.NullOr(Schema.String),
  title: Schema.String,
  body: Schema.String,
  createdMs: Schema.Number,
  updatedMs: Schema.Number,
  pinned: Schema.Boolean,
  /** When it was archived (deleted); `null` while it is live. */
  archivedMs: Schema.NullOr(Schema.Number),
});
export type Note = typeof Note.Type;

export class NoteFailed extends Schema.TaggedError<NoteFailed>()("NoteFailed", {
  reason: Schema.Literals(NOTE_FAILURE_REASONS),
}) {}

export const NoteRpcs = RpcGroup.make(
  /**
   * The notes of a project (`projectId`), or the Global ones (`null`), archived ones included:
   * pinned first, then the most recently updated.
   */
  Rpc.make("ListNotes", {
    payload: { projectId: Schema.NullOr(Schema.String) },
    success: Schema.Array(Note),
    error: NoteFailed,
  }),
  /** A new note in a project (or Global); a missing project is `not-found`. */
  Rpc.make("CreateNote", {
    payload: { projectId: Schema.NullOr(Schema.String), title: Schema.String, body: Schema.String },
    success: Note,
    error: NoteFailed,
  }),
  /**
   * Changes a note's title and body (the editor's autosave); returns the stored note. An archived
   * note is `archived`. `baseUpdatedMs`: the `updatedMs` of the version the edit started from; a
   * note stored since with another one is `stale` (nothing is written).
   */
  Rpc.make("UpdateNote", {
    payload: {
      id: Schema.String,
      title: Schema.String,
      body: Schema.String,
      baseUpdatedMs: Schema.optional(Schema.Number),
    },
    success: Note,
    error: NoteFailed,
  }),
  /** Pins or unpins a note. */
  Rpc.make("SetNotePinned", {
    payload: { id: Schema.String, pinned: Schema.Boolean },
    success: Note,
    error: NoteFailed,
  }),
  /** `archived: true` deletes the note to the Archived group; `false` restores it. */
  Rpc.make("SetNoteArchived", {
    payload: { id: Schema.String, archived: Schema.Boolean },
    success: Note,
    error: NoteFailed,
  }),
);
