import type { LineComment } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { isConnected } from "@/data/connection";

/*
 * Comments written on a thread's changed lines and not sent yet. They wait for the thread's next
 * message, which takes them all along, and are kept in `localStorage`: a restart, or a send that
 * failed, loses none. Every access is guarded: with storage blocked they last while the app runs.
 */

export interface Draft extends LineComment {
  readonly id: string;
}

const KEY = "aftermath.lineComments.v1";
const NONE: ReadonlyArray<Draft> = [];
type Stored = Record<string, ReadonlyArray<Draft>>;

const isDraft = (v: unknown): v is Draft => {
  const d = v as Partial<Draft> | null;
  return typeof d === "object" && d !== null && [d.id, d.path, d.code, d.text].every((s) => typeof s === "string") && (d.side === "old" || d.side === "new") && Number.isInteger(d.start) && Number.isInteger(d.end);
};

const read = (): Stored => {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    if (typeof raw !== "object" || raw === null) return {};
    return Object.fromEntries(Object.entries(raw).flatMap(([id, list]) => (Array.isArray(list) && list.some(isDraft) ? [[id, list.filter(isDraft)]] : [])));
  } catch {
    return {};
  }
};

let byThread: Stored | null = null;
const all = (): Stored => (byThread ??= read());
const listeners = new Set<() => void>();
/** Threads whose last send of comments failed, and whether the app's server was out of reach then. */
const unsent = new Map<string, "offline" | "refused">();

const tell = (): void => {
  for (const l of listeners) l();
};
const put = (threadId: string, list: ReadonlyArray<Draft>): void => {
  const { [threadId]: _, ...rest } = all();
  byThread = list.length === 0 ? rest : { ...rest, [threadId]: list };
  unsent.delete(threadId);
  try {
    window.localStorage.setItem(KEY, JSON.stringify(byThread));
  } catch {
    // Blocked or full: kept while the app runs.
  }
  tell();
};

// Another window of the app wrote one.
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    byThread = null;
    tell();
  });

export const draftsOf = (threadId: string): ReadonlyArray<Draft> => all()[threadId] ?? NONE;

export const addDrafts = (threadId: string, comments: ReadonlyArray<LineComment>): void =>
  put(threadId, [...draftsOf(threadId), ...comments.map((c) => ({ ...c, id: crypto.randomUUID() }))]);
export const changeDraft = (threadId: string, id: string, change: Partial<LineComment>): void =>
  put(threadId, draftsOf(threadId).map((d) => (d.id === id ? { ...d, ...change } : d)));
export const deleteDraft = (threadId: string, id: string): void => put(threadId, draftsOf(threadId).filter((d) => d.id !== id));
export const clearDrafts = (threadId: string): void => put(threadId, NONE);

/** Puts back what a failed send had taken, and says it failed. */
export const draftsNotSent = (threadId: string, taken: ReadonlyArray<Draft>): void => {
  if (taken.length === 0) return;
  put(threadId, [...taken, ...draftsOf(threadId)]);
  unsent.set(threadId, isConnected() ? "refused" : "offline");
  tell();
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useDrafts = (threadId: string | null): ReadonlyArray<Draft> => useSyncExternalStore(subscribe, () => (threadId === null ? NONE : draftsOf(threadId)));
export const useDraftsUnsent = (threadId: string): "offline" | "refused" | null => useSyncExternalStore(subscribe, () => unsent.get(threadId) ?? null);

/*
 * The one comment being written on a thread: kept here, not in the diff that draws it, so another
 * file, a closed tab or a diff scrolled away does not lose what was typed.
 */
export interface Writing extends LineComment {
  /** The draft it changes; null for a new comment. */
  readonly id: string | null;
}
const writing = new Map<string, Writing>();

export const writingOf = (threadId: string): Writing | null => writing.get(threadId) ?? null;
export const useWriting = (threadId: string): Writing | null => useSyncExternalStore(subscribe, () => writingOf(threadId));

export const changeWriting = (threadId: string, text: string): void => {
  const w = writing.get(threadId);
  if (w === undefined) return;
  writing.set(threadId, { ...w, text });
  tell();
};
export const cancelWriting = (threadId: string): void => {
  writing.delete(threadId);
  tell();
};
/** Keeps what is written as a comment; written empty, a new one is dropped and an old one stays as it was. */
export const saveWriting = (threadId: string): void => {
  const w = writing.get(threadId);
  if (w === undefined) return;
  writing.delete(threadId);
  const { id, ...comment } = w;
  const text = comment.text.trim();
  if (text === "") tell();
  else if (id !== null && draftsOf(threadId).some((d) => d.id === id)) changeDraft(threadId, id, { text });
  else addDrafts(threadId, [{ ...comment, text }]);
};
/** Starts a comment (or a change to one). One already being written is kept, not thrown away. */
export const startWriting = (threadId: string, w: Writing): void => {
  saveWriting(threadId);
  writing.set(threadId, w);
  tell();
};
