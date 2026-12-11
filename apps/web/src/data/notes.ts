import type { Note, NoteFailureReason } from "@aftermath/contracts";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { call } from "./connection";

/*
 * Notes in the renderer (the side panel's Notes tab, and the composer's `@` menu). One list per
 * scope (a project id, or Global), kept up to date by this window's own writes: notes are the
 * owner's alone (owner-remote RPCs), so nothing else changes them while a window shows them except
 * another window. A scope is (re)loaded each time a Notes tab shows it and each time the `@` menu
 * opens, so a failed load is retried and another window's edits are picked up; a save made from
 * an older version than the stored one is refused by the server (`stale`), never written over it.
 */

/** The Global scope's key (a project id is never empty). */
export const GLOBAL_SCOPE = "";
/** A scope's key: the project id, or `GLOBAL_SCOPE`. */
export const scopeKey = (projectId: string | null): string => projectId ?? GLOBAL_SCOPE;

export interface NotesState {
  readonly notes: readonly Note[];
  readonly load: "idle" | "loading" | "done" | "failed";
}

const EMPTY: NotesState = { notes: [], load: "idle" };
const scopes = new Map<string, NotesState>();
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Pinned first, then the most recently updated (the server's order), archived ones included. */
export const sortNotes = (notes: readonly Note[]): Note[] =>
  [...notes].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) || b.updatedMs - a.updatedMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

const put = (scope: string, next: NotesState): void => {
  scopes.set(scope, next);
  emit();
};

/** Counts this window's note writes; `writtenAt` holds each note's last one. */
let writes = 0;
const writtenAt = new Map<string, number>();

/** A note the server returned replaces the one held (or joins its scope's list). */
const upsert = (note: Note): void => {
  writtenAt.set(note.id, ++writes);
  const scope = scopeKey(note.projectId);
  const cur = scopes.get(scope) ?? EMPTY;
  put(scope, { ...cur, notes: sortNotes([...cur.notes.filter((n) => n.id !== note.id), note]) });
};

/**
 * A finished load's list, merged with what is held: a note written in this window while the load
 * ran (`fresh`) keeps the written version, and stays listed if the server read the list before it
 * existed. Every other note is the server's.
 */
export const mergeLoaded = (held: readonly Note[], loaded: readonly Note[], fresh: (id: string) => boolean): Note[] => {
  const kept = held.filter((n) => fresh(n.id));
  const keptIds = new Set(kept.map((n) => n.id));
  return sortNotes([...loaded.filter((n) => !keptIds.has(n.id)), ...kept]);
};

/** Each scope's load in flight. */
const inflight = new Map<string, Promise<void>>();

/** (Re)loads a scope's notes from the server (one load at a time per scope). */
export const loadNotes = async (projectId: string | null, opts: { readonly fresh?: boolean } = {}): Promise<void> => {
  const scope = scopeKey(projectId);
  const running = inflight.get(scope);
  if (running !== undefined) {
    // A load already runs: wait for it. `fresh` (the owner asked for the latest) then reads again,
    // since that load may have started before what it is asked for was stored.
    await running;
    if (opts.fresh !== true) return;
    return loadNotes(projectId, opts);
  }
  const load = runLoad(projectId, scope).finally(() => inflight.delete(scope));
  inflight.set(scope, load);
  return load;
};

const runLoad = async (projectId: string | null, scope: string): Promise<void> => {
  const cur = scopes.get(scope) ?? EMPTY;
  const startedAt = writes;
  put(scope, { ...cur, load: "loading" });
  const r = await call((c) => c.ListNotes({ projectId }));
  const now = scopes.get(scope) ?? EMPTY;
  put(
    scope,
    r.ok
      ? { notes: mergeLoaded(now.notes, r.value, (id) => (writtenAt.get(id) ?? 0) > startedAt), load: "done" }
      : { ...now, load: "failed" },
  );
};

/** A scope's notes as held now (outside React). */
export const notesNow = (projectId: string | null): NotesState => scopes.get(scopeKey(projectId)) ?? EMPTY;

/** A scope's notes; each reader that subscribes (a Notes tab showing the scope) reloads them. */
export const useNotes = (projectId: string | null): NotesState => {
  const scope = scopeKey(projectId);
  const read = useCallback(() => scopes.get(scope) ?? EMPTY, [scope]);
  const sub = useCallback(
    (cb: () => void) => {
      const off = subscribe(cb);
      void loadNotes(projectId);
      return off;
    },
    [scope, projectId],
  );
  return useSyncExternalStore(sub, read);
};

/**
 * A scope's notes without loading them until `active` (the composer's `@` menu opens): a chat that
 * never mentions a note never asks for them. Each opening reloads them (a failed load is retried).
 */
export const useNotesWhen = (projectId: string | null, active: boolean): NotesState => {
  const scope = scopeKey(projectId);
  const read = useCallback(() => scopes.get(scope) ?? EMPTY, [scope]);
  const state = useSyncExternalStore(subscribe, read);
  useEffect(() => {
    if (active) void loadNotes(projectId);
  }, [active, scope, projectId]);
  return state;
};

export type NoteResult = { readonly ok: true; readonly note: Note } | { readonly ok: false; readonly reason: NoteFailureReason | "offline" };

const reasonOf = (error: unknown): NoteFailureReason | "offline" => {
  if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "NoteFailed" && "reason" in error) {
    return error.reason as NoteFailureReason;
  }
  return "offline";
};

const settle = (r: { ok: true; value: Note } | { ok: false; error: unknown }): NoteResult => {
  if (!r.ok) return { ok: false, reason: reasonOf(r.error) };
  upsert(r.value);
  return { ok: true, note: r.value };
};

export const createNote = async (projectId: string | null, title: string, body = ""): Promise<NoteResult> =>
  settle(await call((c) => c.CreateNote({ projectId, title, body })));

/** `baseUpdatedMs`: the version the edit started from; the server refuses it once another was stored. */
export const updateNote = async (id: string, title: string, body: string, baseUpdatedMs?: number): Promise<NoteResult> =>
  settle(await call((c) => c.UpdateNote({ id, title, body, baseUpdatedMs })));

export const setNotePinned = async (id: string, pinned: boolean): Promise<NoteResult> =>
  settle(await call((c) => c.SetNotePinned({ id, pinned })));

export const setNoteArchived = async (id: string, archived: boolean): Promise<NoteResult> =>
  settle(await call((c) => c.SetNoteArchived({ id, archived })));

/** Copy for a failed note write (fixed text, never server text). */
export const NOTE_FAILURE_COPY: Readonly<Record<NoteFailureReason | "offline", string>> = {
  db: "Couldn't save the note",
  "not-found": "This note no longer exists",
  "too-large": "This note is too large to save",
  archived: "This note is archived: restore it to edit",
  stale: "Changed in another window: this edit isn't saved",
  offline: "Not connected: the note isn't saved yet",
};

/** A note's shown title: its own, else "Untitled". */
export const noteTitleOf = (note: Pick<Note, "title">): string => (note.title.trim() === "" ? "Untitled" : note.title);

/** Whether a note matches a search: every word of `query`, in its title or body, any case. */
export const noteMatches = (note: Pick<Note, "title" | "body">, query: string): boolean => {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return true;
  const hay = `${note.title}\n${note.body}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};

/** The file a note exports to (and is attached as): its title made safe for a file name, `.md`. */
export const noteFileName = (note: Pick<Note, "title">): string => {
  // eslint-disable-next-line no-control-regex
  const base = noteTitleOf(note).replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, "-").replace(/\s+/g, " ").trim().slice(0, 100);
  return `${base === "" ? "Untitled" : base}.md`;
};
