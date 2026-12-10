import type { Note, NoteFailureReason } from "@aftermath/contracts";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { call } from "./connection";

/*
 * Notes in the renderer (the side panel's Notes tab, and the composer's `@` menu). One list per
 * scope (a project id, or Global), loaded on first use and kept up to date by this window's own
 * writes: notes are the owner's alone (owner-remote RPCs), so nothing else changes them while a
 * window shows them except another window, which the next load (a tab opening) picks up.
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

/** A note the server returned replaces the one held (or joins its scope's list). */
const upsert = (note: Note): void => {
  const scope = scopeKey(note.projectId);
  const cur = scopes.get(scope) ?? EMPTY;
  put(scope, { ...cur, notes: sortNotes([...cur.notes.filter((n) => n.id !== note.id), note]) });
};

/** (Re)loads a scope's notes from the server. */
export const loadNotes = async (projectId: string | null): Promise<void> => {
  const scope = scopeKey(projectId);
  const cur = scopes.get(scope) ?? EMPTY;
  if (cur.load === "loading") return;
  put(scope, { ...cur, load: "loading" });
  const r = await call((c) => c.ListNotes({ projectId }));
  const now = scopes.get(scope) ?? EMPTY;
  put(scope, r.ok ? { notes: sortNotes(r.value), load: "done" } : { ...now, load: "failed" });
};

/** A scope's notes; the first reader loads them. */
export const useNotes = (projectId: string | null): NotesState => {
  const scope = scopeKey(projectId);
  const read = useCallback(() => scopes.get(scope) ?? EMPTY, [scope]);
  const sub = useCallback(
    (cb: () => void) => {
      const off = subscribe(cb);
      if ((scopes.get(scope) ?? EMPTY).load === "idle") void loadNotes(projectId);
      return off;
    },
    [scope, projectId],
  );
  return useSyncExternalStore(sub, read);
};

/**
 * A scope's notes without loading them until `active` (the composer's `@` menu opens): a chat that
 * never mentions a note never asks for them.
 */
export const useNotesWhen = (projectId: string | null, active: boolean): NotesState => {
  const scope = scopeKey(projectId);
  const read = useCallback(() => scopes.get(scope) ?? EMPTY, [scope]);
  const state = useSyncExternalStore(subscribe, read);
  useEffect(() => {
    if (active && (scopes.get(scope) ?? EMPTY).load === "idle") void loadNotes(projectId);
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

export const updateNote = async (id: string, title: string, body: string): Promise<NoteResult> =>
  settle(await call((c) => c.UpdateNote({ id, title, body })));

export const setNotePinned = async (id: string, pinned: boolean): Promise<NoteResult> =>
  settle(await call((c) => c.SetNotePinned({ id, pinned })));

export const setNoteArchived = async (id: string, archived: boolean): Promise<NoteResult> =>
  settle(await call((c) => c.SetNoteArchived({ id, archived })));

/** Copy for a failed note write (fixed text, never server text). */
export const NOTE_FAILURE_COPY: Readonly<Record<NoteFailureReason | "offline", string>> = {
  db: "Couldn't save the note",
  "not-found": "This note no longer exists",
  "too-large": "This note is too large to save",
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
