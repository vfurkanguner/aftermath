import { type Note, NOTE_BODY_MAX_CHARS, NOTE_TITLE_MAX_CHARS, noteMarker, type NoteOp, NOTES_SERVER_NAME, type TurnToolResult, type TurnToolServer } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { TurnCaller } from "../chat/chat-service.js";
import { flag, ok, rawText, refused, whole, word } from "../panel/tool-input.js";
import * as store from "./store.js";

/*
 * The agents' note tools (`aftermath-notes`, owner request 2026-12-25), on an owner's chat: the
 * notes of the chat's project and the Global ones, never another project's. Every edit starts from
 * the version it read, so text the owner saved meanwhile is never written over; a note is archived,
 * never deleted. The window shows a change as soon as the call is done.
 */

export interface NotesToolsTurn {
  readonly projectId: string;
  readonly caller: TurnCaller;
  readonly cardTurn: boolean;
  /** An outside agent's message: the owner's notes (the Global ones too) are not for it. */
  readonly outside?: boolean | undefined;
}

export const notesToolsAllowedFor = (turn: NotesToolsTurn): boolean => turn.caller !== "remote-non-owner" && !turn.cardTurn && turn.outside !== true;

/** The most text one `note_read` returns; `offset` reads on. */
export const NOTE_READ_MAX_CHARS = 100_000;

export const NOTE_TOOL_COPY = {
  notFound: "There is no such note in this project or among the Global ones. note_list lists them.",
  failed: "Aftermath could not reach its notes; try again.",
  tooLarge: `Too long: a note holds at most ${NOTE_BODY_MAX_CHARS} characters. Nothing was saved.`,
  archived: "That note is archived. Restore it first (note_archive with archived: false).",
  stale: "The note changed since you read it. Read it again, then make your change. Nothing was saved.",
  oneChange: "Pass one of: body with version, old_text with new_text, or append. title can go with any of them, or alone.",
  needsVersion: "To replace the whole body pass the version note_read gave you, so newer text is not lost.",
  noMatch: "old_text is not in the note. Read it again and copy the text exactly.",
  manyMatches: "old_text is in the note more than once. Include more of the text around it.",
  empty: "A new note needs a title or a body.",
  none: "There are no notes yet.",
} as const;

const titleOf = (note: Pick<Note, "title">): string => (note.title === "" ? "Untitled" : note.title);

class Refusal {
  readonly _tag = "Refusal";
  constructor(readonly text: string) {}
}
const refuse = (text: string) => Effect.fail(new Refusal(text));

export const notesToolServer = (sql: SqlClient.SqlClient, turn: NotesToolsTurn): TurnToolServer => {
  const answer = <E>(body: Effect.Effect<TurnToolResult, E, SqlClient.SqlClient>): Effect.Effect<TurnToolResult> =>
    body.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catch((e) => Effect.succeed(refused(e instanceof Refusal ? e.text : NOTE_TOOL_COPY.failed))),
      Effect.catchDefect(() => Effect.succeed(refused(NOTE_TOOL_COPY.failed))),
    );
  /** The note, when this chat may see it. */
  const noteOf = (id: string | undefined) =>
    Effect.gen(function* () {
      const note = id === undefined ? undefined : Option.getOrUndefined(yield* store.get(id));
      if (note === undefined || (note.projectId !== null && note.projectId !== turn.projectId)) return yield* refuse(NOTE_TOOL_COPY.notFound);
      return note;
    });
  const changed = (op: NoteOp, id: string, text: (note: Note) => string) =>
    Effect.gen(function* () {
      const note = yield* noteOf(id);
      return ok(`${noteMarker({ id, global: note.projectId === null, op })} ${text(note)}`);
    });
  const NOTE = { name: "note", description: "The note's id.", required: true } as const;

  return {
    name: NOTES_SERVER_NAME,
    tools: [
      {
        name: "note_list",
        description: "List the owner's notes for this project and their Global ones (shown in every project), kept in Aftermath, not in the repo: id, title, scope. query keeps the ones whose title or body holds every word of it.",
        params: [
          { name: "query", description: "Words to look for.", required: false },
          { name: "archived", description: "true: the archived notes instead.", required: false, values: ["true", "false"] },
        ],
        call: (input) =>
          answer(
            Effect.gen(function* () {
              const words = (word(input, "query") ?? "").toLowerCase().split(/\s+/).filter((w) => w !== "");
              const archived = flag(input, "archived") === true;
              const all = [...(yield* store.list(turn.projectId)), ...(yield* store.list(null))].filter((n) => (n.archivedMs !== null) === archived);
              const found = all.filter((n) => words.every((w) => `${n.title}\n${n.body}`.toLowerCase().includes(w)));
              if (found.length === 0) return ok(all.length === 0 ? NOTE_TOOL_COPY.none : "No note matches.");
              return ok(found.map((n) => `${n.id}  "${titleOf(n)}"  ${n.projectId === null ? "global" : "project"}${n.pinned ? ", pinned" : ""}, ${n.body.length} characters`).join("\n"));
            }),
          ),
      },
      {
        name: "note_read",
        description: "Read one of the owner's notes (markdown).",
        params: [NOTE, { name: "offset", description: "The character to start from, to read on in a long note (default 0).", required: false }],
        call: (input) =>
          answer(
            Effect.gen(function* () {
              const note = yield* noteOf(word(input, "note"));
              const offset = whole(input, "offset", 0) ?? 0;
              const end = Math.min(note.body.length, offset + NOTE_READ_MAX_CHARS);
              const more = end < note.body.length ? ` Read on with offset ${end} (of ${note.body.length}).` : "";
              return ok(`"${titleOf(note)}", version ${note.updatedMs}${note.archivedMs === null ? "" : ", archived"}.${more}\n\n${note.body.slice(offset, end)}`);
            }),
          ),
      },
      {
        name: "note_create",
        description: "Write a new note for the owner, in markdown. It is kept in Aftermath's Notes tab, never in the repo.",
        params: [
          { name: "title", description: `At most ${NOTE_TITLE_MAX_CHARS} characters.`, required: true },
          { name: "body", description: "The note, in markdown.", required: false },
          { name: "scope", description: "project (default): this project's notes. global: shown in every project.", required: false, values: ["project", "global"] },
        ],
        call: (input) =>
          answer(
            Effect.gen(function* () {
              const title = rawText(input, "title") ?? "";
              const body = rawText(input, "body") ?? "";
              if (title.trim() === "" && body.trim() === "") return yield* refuse(NOTE_TOOL_COPY.empty);
              if (body.length > NOTE_BODY_MAX_CHARS) return yield* refuse(NOTE_TOOL_COPY.tooLarge);
              const id = yield* store.create(word(input, "scope") === "global" ? null : turn.projectId, title, body);
              return yield* changed("create", id, (n) => `Created the note "${titleOf(n)}" (id ${n.id}, version ${n.updatedMs}). panel_open with tab notes and this id shows it.`);
            }),
          ),
      },
      {
        name: "note_update",
        description:
          "Change one of the owner's notes: replace one passage (old_text, new_text), add to the end (append), or replace the whole body (body with version). Prefer the smallest change and keep the owner's own words.",
        params: [
          NOTE,
          { name: "title", description: "A new title.", required: false },
          { name: "old_text", description: "The exact text to replace; it must be in the note once.", required: false },
          { name: "new_text", description: "What to put in its place; empty removes it.", required: false },
          { name: "append", description: "Text added on a new line at the end.", required: false },
          { name: "body", description: "The whole new body, in markdown.", required: false },
          { name: "version", description: "With body: the version note_read gave.", required: false },
        ],
        call: (input) =>
          answer(
            Effect.gen(function* () {
              const note = yield* noteOf(word(input, "note"));
              if (note.archivedMs !== null) return yield* refuse(NOTE_TOOL_COPY.archived);
              const title = rawText(input, "title");
              const oldText = rawText(input, "old_text") || undefined;
              const append = rawText(input, "append") || undefined;
              const whole_ = rawText(input, "body");
              // An agent that sends every argument sends the unused ones empty: an empty body counts only alone.
              const replaces = whole_ !== undefined && (whole_ !== "" || (oldText === undefined && append === undefined && title === undefined));
              const changes = [oldText !== undefined, append !== undefined, replaces].filter(Boolean).length;
              if (changes > 1 || (changes === 0 && (title === undefined || title.trim() === ""))) return yield* refuse(NOTE_TOOL_COPY.oneChange);
              let body = note.body;
              let base = note.updatedMs;
              if (oldText !== undefined) {
                const at = body.indexOf(oldText);
                if (at < 0) return yield* refuse(NOTE_TOOL_COPY.noMatch);
                if (body.indexOf(oldText, at + 1) >= 0) return yield* refuse(NOTE_TOOL_COPY.manyMatches);
                body = `${body.slice(0, at)}${rawText(input, "new_text") ?? ""}${body.slice(at + oldText.length)}`;
              } else if (append !== undefined) {
                body = body === "" ? append : `${body}${body.endsWith("\n") ? "" : "\n"}${append}`;
              } else if (replaces) {
                const version = whole(input, "version", 0);
                if (version === undefined) return yield* refuse(NOTE_TOOL_COPY.needsVersion);
                base = version;
                body = whole_ ?? "";
              }
              if (body.length > NOTE_BODY_MAX_CHARS) return yield* refuse(NOTE_TOOL_COPY.tooLarge);
              const outcome = yield* store.update(note.id, title === undefined || title.trim() === "" ? note.title : title, body, base);
              if (outcome === "missing") return yield* refuse(NOTE_TOOL_COPY.notFound);
              if (outcome === "archived") return yield* refuse(NOTE_TOOL_COPY.archived);
              if (outcome === "stale") return yield* refuse(NOTE_TOOL_COPY.stale);
              return yield* changed("update", note.id, (n) => `Saved "${titleOf(n)}" (version ${n.updatedMs}).`);
            }),
          ),
      },
      {
        name: "note_pin",
        description: "Pin a note to the top of the owner's list, or unpin it.",
        params: [NOTE, { name: "pinned", description: "true (default) pins it, false unpins it.", required: false, values: ["true", "false"] }],
        call: (input) =>
          answer(
            Effect.gen(function* () {
              const note = yield* noteOf(word(input, "note"));
              const pinned = flag(input, "pinned") ?? true;
              yield* store.setPinned(note.id, pinned);
              return yield* changed("pin", note.id, (n) => `${pinned ? "Pinned" : "Unpinned"} "${titleOf(n)}".`);
            }),
          ),
      },
      {
        name: "note_archive",
        description: "Archive a note, or restore an archived one. An archived note is kept: the owner can restore it.",
        params: [NOTE, { name: "archived", description: "true (default) archives it, false restores it.", required: false, values: ["true", "false"] }],
        call: (input) =>
          answer(
            Effect.gen(function* () {
              const note = yield* noteOf(word(input, "note"));
              const archived = flag(input, "archived") ?? true;
              yield* store.setArchived(note.id, archived);
              return yield* changed("archive", note.id, (n) => `${archived ? "Archived" : "Restored"} "${titleOf(n)}".`);
            }),
          ),
      },
    ],
  };
};

export const notesToolsProvider =
  (sql: SqlClient.SqlClient) =>
  (turn: NotesToolsTurn): ReadonlyArray<TurnToolServer> =>
    notesToolsAllowedFor(turn) ? [notesToolServer(sql, turn)] : [];
