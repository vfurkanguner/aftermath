import {
  EDITOR_STATUS_POLL_MS,
  type EditorDirEntry,
  type EditorFileChange,
  type EditorGitMark,
  type EditorMatch,
  type EditorTarget,
  MOVE_COPY,
  type EditorTargetInfo,
  editorTargetKey,
} from "@aftermath/contracts";
import { EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { Cause, Effect, Exit, Stream } from "effect";
import { useSyncExternalStore } from "react";
import { call, onConnected } from "@/data/connection";
import { marksByPath, parentsOf } from "./editor-view";

/*
 * The side panel Editor's state (2026-12-10), one per Editor tab (keyed by the side tab's id), in
 * renderer memory, outside React: only the active side tab's body is mounted, so a tab's open
 * files, their undo history (CodeMirror `EditorState`s), the tree and the search survive switching
 * tabs or chats. Every server refusal comes back in the server's own words.
 *
 * Safety with agents: the open files are watched (`EditorWatch`). A change on disk reloads a clean
 * file in place (an undoable edit, with a notice); a dirty one gets the conflict bar. A save sends
 * the etag the file was read with, so a write never silently overwrites a change it did not see.
 */

export type DocKind = "loading" | "text" | "binary" | "too-large" | "error";

export interface EditorDoc {
  readonly path: string;
  readonly kind: DocKind;
  readonly error: string | null;
  /** Text files: the editor state (kept while the view is unmounted). */
  readonly state: EditorState | null;
  /** The text as last read or saved: `dirty` compares against it. */
  readonly saved: Text | null;
  /** The disk bytes this buffer is based on; a save sends it as `ifMatch`. */
  readonly etag: string | null;
  readonly size: number;
  /** The file's line ending (CodeMirror splits on any): a save writes the text back with it. */
  readonly eol: "\n" | "\r\n" | "\r";
  readonly dirty: boolean;
  readonly saving: boolean;
  /** The file changed (etag) or was deleted (null) on disk while this buffer was dirty. */
  readonly conflict: { readonly etag: string | null } | null;
  /** A quiet line under the tabs ("Reloaded: changed on disk"). */
  readonly notice: string | null;
  /** Where the view goes once mounted (1-based). */
  readonly goto: { readonly line: number; readonly column: number | null; readonly seq: number } | null;
}

export type DirState = { readonly kind: "loading" } | { readonly kind: "ok"; readonly entries: readonly EditorDirEntry[]; readonly truncated: boolean } | { readonly kind: "error"; readonly message: string };

export interface SearchState {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly running: boolean;
  readonly results: readonly EditorMatch[] | null;
  readonly truncated: boolean;
  readonly error: string | null;
}

export interface EditorTabState {
  readonly projectId: string;
  readonly threadId: string | null;
  readonly targets: readonly EditorTargetInfo[];
  readonly target: EditorTarget | null;
  /** The chat's own checkout (its worktree, else the project root), as the server last said. */
  readonly home: EditorTarget | null;
  /** The owner closed this side tab with unsaved files: the side tab key the confirm closes it in. */
  readonly closeAsk: string | null;
  readonly loadError: string | null;
  readonly docs: readonly EditorDoc[];
  readonly active: string | null;
  /** The file beside the active one, or null when the Editor is not split. */
  readonly split: string | null;
  readonly expanded: ReadonlySet<string>;
  readonly dirs: ReadonlyMap<string, DirState>;
  readonly marks: ReadonlyMap<string, EditorGitMark>;
  readonly showTree: boolean;
  readonly pane: "files" | "search";
  readonly search: SearchState;
  readonly quickOpen: boolean;
  /** A transient message ("Saved", a refusal), with its tone. */
  readonly message: { readonly tone: "info" | "danger"; readonly text: string; readonly seq: number } | null;
  /** The tree entry being renamed or created in place. */
  readonly editing: { readonly kind: "rename"; readonly path: string } | { readonly kind: "new"; readonly dir: string; readonly entry: "file" | "dir" } | null;
}

const EMPTY_SEARCH: SearchState = { query: "", regex: false, caseSensitive: false, running: false, results: null, truncated: false, error: null };

const tabs = new Map<string, EditorTabState>();
const listeners = new Set<() => void>();
/** Mounted CodeMirror views, by `tabId\0path`: a reload goes through the view so its history keeps it. */
const views = new Map<string, EditorView>();
/** Requests made before the tab knew its checkout (open from chat). */
const pending = new Map<string, Array<{ path: string; line: number | null; column: number | null; onMissing: (() => void) | undefined }>>();
const watches = new Map<string, { key: string; stop: () => void }>();
let seq = 0;

const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const get = (tabId: string): EditorTabState | undefined => tabs.get(tabId);
const put = (tabId: string, next: EditorTabState) => {
  tabs.set(tabId, next);
  emit();
  syncWatch(tabId);
};
const patch = (tabId: string, f: (s: EditorTabState) => EditorTabState) => {
  const cur = tabs.get(tabId);
  if (cur !== undefined) put(tabId, f(cur));
};
const patchDoc = (tabId: string, path: string, f: (d: EditorDoc) => EditorDoc) =>
  patch(tabId, (s) => ({ ...s, docs: s.docs.map((d) => (d.path === path ? f(d) : d)) }));
const docOf = (tabId: string, path: string): EditorDoc | undefined => tabs.get(tabId)?.docs.find((d) => d.path === path);

/** Every Editor tab's state change (the "Open" page counts the files open in the chat's tabs). */
export const subscribeEditorTabs = subscribe;

export const useEditorTab = (tabId: string): EditorTabState | undefined => useSyncExternalStore(subscribe, () => tabs.get(tabId));

/** The open files at `path` or under it (a folder) that hold unsaved changes. */
export const dirtyUnder = (docs: readonly EditorDoc[], path: string): readonly EditorDoc[] =>
  docs.filter((d) => d.dirty && (d.path === path || d.path.startsWith(`${path}/`)));

export const errorText = (error: unknown): string => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const e = error as { _tag: unknown; message?: unknown; what?: unknown };
    if (e._tag === "EditorRefused" && typeof e.message === "string") return e.message;
    if (e._tag === "NotFound") return `That ${typeof e.what === "string" ? e.what : "item"} is gone`;
    if (e._tag === "ThreadMoveRefused") return MOVE_COPY.panel.offline;
    if (e._tag === "Disconnected") return "Not connected to Aftermath";
  }
  return "Something went wrong";
};
const reasonOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "reason" in error ? String((error as { reason: unknown }).reason) : null;

export const say = (tabId: string, text: string, tone: "info" | "danger" = "info") =>
  patch(tabId, (s) => ({ ...s, message: { tone, text, seq: ++seq } }));
export const clearMessage = (tabId: string) => patch(tabId, (s) => ({ ...s, message: null }));

const base = (tabId: string): { projectId: string; target: EditorTarget } | null => {
  const s = tabs.get(tabId);
  return s === undefined || s.target === null ? null : { projectId: s.projectId, target: s.target };
};

// ---------------------------------------------------------------------------------------------
// Opening a tab, choosing its checkout.
// ---------------------------------------------------------------------------------------------

/** The tab's state, made (and its checkout loaded) on first use. */
export const ensureEditorTab = (tabId: string, projectId: string, threadId: string | null): void => {
  if (tabs.has(tabId)) return;
  tabs.set(tabId, {
    projectId,
    threadId,
    targets: [],
    target: null,
    home: null,
    closeAsk: null,
    loadError: null,
    docs: [],
    active: null,
    split: null,
    expanded: new Set(),
    dirs: new Map(),
    marks: new Map(),
    showTree: true,
    pane: "files",
    search: EMPTY_SEARCH,
    quickOpen: false,
    message: null,
    editing: null,
  });
  void loadTargets(tabId, true);
};

export const loadTargets = async (tabId: string, pickCurrent: boolean): Promise<void> => {
  const s = get(tabId);
  if (s === undefined) return;
  const r = await call((c) => c.EditorTargets({ projectId: s.projectId, ...(s.threadId === null ? {} : { threadId: s.threadId }) }));
  if (!r.ok) {
    patch(tabId, (t) => ({ ...t, loadError: errorText(r.error) }));
    return;
  }
  const now = get(tabId);
  if (now === undefined) return;
  const cur = now.target;
  const listed = cur !== null && r.value.targets.some((t) => editorTargetKey(t.target) === editorTargetKey(cur));
  const home = r.value.current;
  if (cur === null || pickCurrent) {
    patch(tabId, (t) => ({ ...t, targets: r.value.targets, home, loadError: null }));
    setTarget(tabId, home);
    return;
  }
  if (listed) {
    patch(tabId, (t) => ({ ...t, targets: r.value.targets, home, loadError: null }));
    return;
  }
  // The checkout is gone (a merged card's worktree was removed). Unsaved buffers stay open, so
  // the owner can copy them out; the picker moves on (asking about them first).
  if (now.docs.some((d) => d.dirty)) {
    patch(tabId, (t) => ({ ...t, targets: r.value.targets, home, loadError: GONE_WITH_UNSAVED }));
    return;
  }
  patch(tabId, (t) => ({ ...t, targets: r.value.targets, home, loadError: null }));
  setTarget(tabId, home);
};

export const GONE_WITH_UNSAVED = "This checkout is gone. Copy out your unsaved changes, then pick another checkout.";

/** Whether the tab shows the chat's own checkout (or does not know its checkout yet). */
export const isAtHome = (s: EditorTabState): boolean =>
  s.target === null || s.home === null || editorTargetKey(s.target) === editorTargetKey(s.home);

/**
 * A `path:line` from the chat goes to the chat's own checkout: a tab on another one switches back
 * when nothing there is unsaved. Returns false when it cannot (unsaved files elsewhere).
 */
export const returnHome = (tabId: string): boolean => {
  const s = get(tabId);
  if (s === undefined || isAtHome(s)) return true;
  if (s.docs.some((d) => d.dirty)) return false;
  setTarget(tabId, s.home!);
  return true;
};

/** Switches the checkout: open files close (the caller asked about unsaved ones first). */
export const setTarget = (tabId: string, target: EditorTarget): void => {
  for (const key of [...views.keys()]) if (key.startsWith(`${tabId}\0`)) views.delete(key);
  patch(tabId, (s) => ({
    ...s,
    target,
    loadError: null,
    docs: [],
    active: null,
    split: null,
    expanded: new Set([""]),
    dirs: new Map(),
    marks: new Map(),
    search: { ...s.search, results: null, error: null },
    editing: null,
  }));
  void loadDir(tabId, "");
  void refreshStatus(tabId);
  const queued = pending.get(tabId);
  pending.delete(tabId);
  for (const q of queued ?? []) openFile(tabId, q.path, q.line, q.column, q.onMissing);
};

/** The running card in the current checkout, if writes are refused there now. */
export const runningTarget = (s: EditorTabState): EditorTargetInfo | null => {
  const key = s.target === null ? null : editorTargetKey(s.target);
  return s.targets.find((t) => editorTargetKey(t.target) === key && t.running) ?? null;
};

// ---------------------------------------------------------------------------------------------
// The tree.
// ---------------------------------------------------------------------------------------------

export const loadDir = async (tabId: string, dir: string): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const had = get(tabId)?.dirs.get(dir);
  if (had === undefined) patch(tabId, (s) => ({ ...s, dirs: new Map(s.dirs).set(dir, { kind: "loading" }) }));
  const r = await call((c) => c.EditorListDir({ ...b, path: dir }));
  if (base(tabId)?.target !== b.target) return;
  const next: DirState = r.ok ? { kind: "ok", entries: r.value.entries, truncated: r.value.truncated } : { kind: "error", message: errorText(r.error) };
  patch(tabId, (s) => ({ ...s, dirs: new Map(s.dirs).set(dir, next) }));
};

/** Re-reads every expanded folder (after a create, rename or delete, or on demand). */
export const refreshTree = async (tabId: string): Promise<void> => {
  const s = get(tabId);
  if (s === undefined) return;
  await Promise.all([...s.expanded].map((d) => loadDir(tabId, d)));
  void refreshStatus(tabId);
};

export const toggleDir = (tabId: string, dir: string): void => {
  const s = get(tabId);
  if (s === undefined) return;
  const expanded = new Set(s.expanded);
  if (expanded.has(dir)) expanded.delete(dir);
  else {
    expanded.add(dir);
    void loadDir(tabId, dir);
  }
  put(tabId, { ...s, expanded });
};

export const refreshStatus = async (tabId: string): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const r = await call((c) => c.EditorGitStatus(b));
  if (!r.ok || base(tabId)?.target !== b.target) return;
  patch(tabId, (s) => ({ ...s, marks: marksByPath(r.value.entries) }));
};

/** Re-reads git's status every `EDITOR_STATUS_POLL_MS` while the tab is shown; returns the stop. */
export const pollStatus = (tabId: string): (() => void) => {
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") void refreshStatus(tabId);
  }, EDITOR_STATUS_POLL_MS);
  return () => window.clearInterval(timer);
};

export const setShowTree = (tabId: string, showTree: boolean) => patch(tabId, (s) => ({ ...s, showTree }));
export const setPane = (tabId: string, pane: "files" | "search") => patch(tabId, (s) => ({ ...s, pane, showTree: true }));
export const setQuickOpen = (tabId: string, quickOpen: boolean) => patch(tabId, (s) => ({ ...s, quickOpen }));
export const setEditing = (tabId: string, editing: EditorTabState["editing"]) => patch(tabId, (s) => ({ ...s, editing }));
/** Names a new entry in the tree, in the open file's folder (else at the top). */
export const startNew = (tabId: string, entry: "file" | "dir") =>
  patch(tabId, (s) => ({ ...s, showTree: true, pane: "files", editing: { kind: "new", dir: s.active === null ? "" : parentOf(s.active), entry } }));
export const setCloseAsk = (tabId: string, closeAsk: string | null) => patch(tabId, (s) => ({ ...s, closeAsk }));

// ---------------------------------------------------------------------------------------------
// Files.
// ---------------------------------------------------------------------------------------------

const viewKey = (tabId: string, path: string) => `${tabId}\0${path}`;

export const registerView = (tabId: string, path: string, view: EditorView | null): void => {
  if (view === null) views.delete(viewKey(tabId, path));
  else {
    views.set(viewKey(tabId, path), view);
    if (focusNext === viewKey(tabId, path)) view.focus();
  }
  if (focusNext === viewKey(tabId, path)) focusNext = null;
};

/** The file that takes the keyboard when its text is there. */
let focusNext: string | null = null;
/** Puts the cursor in the open file, now or once it is read. False when no file is open. */
export const focusEditor = (tabId: string): boolean => {
  const path = get(tabId)?.active;
  if (path == null) return false;
  const view = views.get(viewKey(tabId, path));
  if (view !== undefined) view.focus();
  else focusNext = viewKey(tabId, path);
  return true;
};

/** The line ending a file's text uses (its first one wins; LF when it has none). */
export const eolOf = (text: string): EditorDoc["eol"] => {
  const m = /\r\n|\r|\n/.exec(text);
  return m === null ? "\n" : (m[0] as EditorDoc["eol"]);
};

/** A text buffer's content as it would be written: its own line endings. */
export const textOf = (d: EditorDoc): string => (d.state === null ? "" : d.state.doc.sliceString(0, d.state.doc.length, d.eol));

const loadingDoc = (path: string, goto: EditorDoc["goto"]): EditorDoc => ({
  path,
  kind: "loading",
  error: null,
  state: null,
  saved: null,
  etag: null,
  size: 0,
  eol: "\n",
  dirty: false,
  saving: false,
  conflict: null,
  notice: null,
  goto,
});

/**
 * Opens `path` in the tab (or shows it if open), at `line` when given. Before the tab knows its
 * checkout the request waits for it. `onMissing`: the file is not there (a review finding on a
 * file the change deleted); its tab closes and the caller shows something else.
 */
export const openFile = (tabId: string, path: string, line: number | null = null, column: number | null = null, onMissing?: () => void): void => {
  const s = get(tabId);
  if (s === undefined) return;
  if (s.target === null) {
    pending.set(tabId, [...(pending.get(tabId) ?? []), { path, line, column, onMissing }]);
    return;
  }
  const goto = line === null ? null : { line, column, seq: ++seq };
  // The tree follows: the file's folders open.
  const expanded = new Set(s.expanded);
  for (const dir of parentsOf(path)) {
    if (!expanded.has(dir)) {
      expanded.add(dir);
      if (!s.dirs.has(dir)) void loadDir(tabId, dir);
    }
  }
  const open = s.docs.find((d) => d.path === path);
  if (open !== undefined) {
    put(tabId, { ...s, expanded, ...withActive(s, path), docs: goto === null ? s.docs : s.docs.map((d) => (d.path === path ? { ...d, goto } : d)) });
    return;
  }
  put(tabId, { ...s, expanded, active: path, docs: [...s.docs, loadingDoc(path, goto)] });
  void readInto(tabId, path, onMissing);
};

const readInto = async (tabId: string, path: string, onMissing?: () => void): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const r = await call((c) => c.EditorReadFile({ ...b, path }));
  if (base(tabId)?.target !== b.target || docOf(tabId, path) === undefined) return;
  if (!r.ok && onMissing !== undefined && reasonOf(r.error) === "not-found") {
    closeFile(tabId, path);
    onMissing();
    return;
  }
  if (!r.ok) {
    patchDoc(tabId, path, (d) => ({ ...d, kind: "error", error: errorText(r.error) }));
    return;
  }
  const f = r.value;
  if (f.kind !== "text") {
    patchDoc(tabId, path, (d) => ({ ...d, kind: f.kind, etag: f.kind === "binary" ? f.etag : null, size: f.size }));
    return;
  }
  const state = EditorState.create({ doc: f.content });
  patchDoc(tabId, path, (d) => ({ ...d, kind: "text", state, saved: state.doc, etag: f.etag, size: f.size, eol: eolOf(f.content), dirty: false, error: null }));
};

/** The view's new state (every transaction): `dirty` recomputed; a re-render only when it flips. */
export const updateDocState = (tabId: string, path: string, state: EditorState): void => {
  const s = get(tabId);
  const i = s?.docs.findIndex((d) => d.path === path) ?? -1;
  if (s === undefined || i < 0) return;
  const d = s.docs[i]!;
  const dirty = d.saved === null ? false : !state.doc.eq(d.saved);
  const docs = [...s.docs];
  docs[i] = { ...d, state, dirty };
  if (dirty === d.dirty) {
    // Silent: the same snapshot shape for React, the new state kept for the next mount.
    tabs.set(tabId, { ...s, docs });
    return;
  }
  put(tabId, { ...s, docs });
};

/** Shows `path` on the left; the file already on the right trades places with the one there. */
const withActive = (s: EditorTabState, path: string): Pick<EditorTabState, "active" | "split"> => ({ active: path, split: s.split === path ? s.active : s.split });
export const activate = (tabId: string, path: string) => patch(tabId, (s) => ({ ...s, ...withActive(s, path) }));

export const setSplit = (tabId: string, split: string | null) => patch(tabId, (s) => ({ ...s, split }));
/** The file on the right, when the Editor is split. */
export const splitDocOf = (s: EditorTabState): EditorDoc | null => (s.split === null || s.split === s.active ? null : (s.docs.find((d) => d.path === s.split) ?? null));

/** Closes a file (the caller asked about unsaved changes first). */
export const closeFile = (tabId: string, path: string): void => {
  registerView(tabId, path, null);
  patch(tabId, (s) => {
    const i = s.docs.findIndex((d) => d.path === path);
    if (i < 0) return s;
    const docs = s.docs.filter((d) => d.path !== path);
    const active = s.active !== path ? s.active : (docs[Math.max(0, i - 1)]?.path ?? null);
    return { ...s, docs, active, split: s.split === path || s.split === active ? null : s.split };
  });
};

/** Replaces the buffer's text with `content` (as one edit, so Undo brings the old text back). */
const replaceText = (tabId: string, path: string, content: string): EditorState | null => {
  const d = docOf(tabId, path);
  if (d?.state == null) return null;
  const view = views.get(viewKey(tabId, path));
  const change = { from: 0, to: (view?.state ?? d.state).doc.length, insert: content };
  if (view !== undefined) {
    view.dispatch({ changes: change });
    return view.state;
  }
  return d.state.update({ changes: change }).state;
};

/**
 * Reads the file again and takes it as the buffer's text (Reload, or a clean file changed on disk).
 * `ifClean`: the owner may type while the read is on its way; a buffer dirty by then keeps its
 * text and gets the conflict bar instead.
 */
export const reloadFile = async (tabId: string, path: string, notice: string | null = null, ifClean = false): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const r = await call((c) => c.EditorReadFile({ ...b, path }));
  if (base(tabId)?.target !== b.target || docOf(tabId, path) === undefined) return;
  if (ifClean && docOf(tabId, path)?.dirty === true) {
    const etag = r.ok && r.value.kind !== "too-large" ? r.value.etag : null;
    patchDoc(tabId, path, (d) => ({ ...d, conflict: { etag } }));
    return;
  }
  if (!r.ok) {
    say(tabId, errorText(r.error), "danger");
    return;
  }
  const f = r.value;
  if (f.kind !== "text") {
    registerView(tabId, path, null);
    patchDoc(tabId, path, (d) => ({ ...d, kind: f.kind, state: null, saved: null, etag: f.kind === "binary" ? f.etag : null, size: f.size, dirty: false, conflict: null, notice }));
    return;
  }
  const state = replaceText(tabId, path, f.content) ?? EditorState.create({ doc: f.content });
  patchDoc(tabId, path, (d) => ({ ...d, kind: "text", state, saved: state.doc, etag: f.etag, size: f.size, eol: eolOf(f.content), dirty: false, conflict: null, notice, error: null }));
};

/** Keep mine: the conflict is dismissed, and the next save overwrites what is on disk now. */
export const keepMine = (tabId: string, path: string): void =>
  patchDoc(tabId, path, (d) => (d.conflict === null ? d : { ...d, etag: d.conflict.etag, conflict: null }));

export const clearNotice = (tabId: string, path: string) => patchDoc(tabId, path, (d) => ({ ...d, notice: null }));

/** ⌘S. A file deleted on disk under a kept buffer is written again as a new file. */
export const saveFile = async (tabId: string, path: string): Promise<boolean> => {
  const b = base(tabId);
  const d = docOf(tabId, path);
  if (b === null || d === undefined || d.kind !== "text" || d.state === null || d.saving) return false;
  if (d.conflict !== null) {
    say(tabId, "The file changed on disk: Reload, Keep mine or Compare first", "danger");
    return false;
  }
  const content = textOf(d);
  const sent = d.state.doc;
  patchDoc(tabId, path, (x) => ({ ...x, saving: true }));
  const r = await call((c) => c.EditorWriteFile({ ...b, path, content, ifMatch: d.etag }));
  if (base(tabId)?.target !== b.target) return false;
  if (!r.ok) {
    patchDoc(tabId, path, (x) => ({ ...x, saving: false }));
    if (reasonOf(r.error) === "conflict") {
      const disk = await call((c) => c.EditorReadFile({ ...b, path }));
      const etag = disk.ok && disk.value.kind !== "too-large" ? disk.value.etag : null;
      patchDoc(tabId, path, (x) => ({ ...x, conflict: { etag } }));
      return false;
    }
    if (reasonOf(r.error) === "agent-running") void loadTargets(tabId, false);
    say(tabId, errorText(r.error), "danger");
    return false;
  }
  patchDoc(tabId, path, (x) => {
    const now = x.state?.doc ?? sent;
    return { ...x, saving: false, etag: r.value.etag, saved: sent, dirty: !now.eq(sent), notice: null };
  });
  void refreshStatus(tabId);
  return true;
};

/** The disk's text now (Compare), or the reason it cannot be shown. */
export const diskText = async (tabId: string, path: string): Promise<{ ok: true; text: string } | { ok: false; why: string }> => {
  const b = base(tabId);
  if (b === null) return { ok: false, why: "No checkout" };
  const r = await call((c) => c.EditorReadFile({ ...b, path }));
  if (!r.ok) return reasonOf(r.error) === "not-found" ? { ok: true, text: "" } : { ok: false, why: errorText(r.error) };
  return r.value.kind === "text" ? { ok: true, text: r.value.content } : { ok: false, why: "The file on disk is not text" };
};

// ---------------------------------------------------------------------------------------------
// Watching the open files.
// ---------------------------------------------------------------------------------------------

const onDiskChange = (tabId: string, change: EditorFileChange): void => {
  const d = docOf(tabId, change.path);
  // A too-large file has no buffer, nor an etag to compare (the watch's is a size and time).
  if (d === undefined || d.kind === "loading" || d.kind === "too-large" || d.saving) return;
  if (change.etag === d.etag) return;
  if (d.conflict !== null && d.conflict.etag === change.etag) return;
  if (d.dirty) {
    patchDoc(tabId, change.path, (x) => ({ ...x, conflict: { etag: change.etag } }));
    return;
  }
  if (change.etag === null) {
    patchDoc(tabId, change.path, (x) => ({ ...x, notice: "Deleted on disk", etag: null }));
    return;
  }
  void reloadFile(tabId, change.path, "Reloaded: changed on disk", true);
};

/** Keeps one `EditorWatch` per tab on its open files, re-subscribed when the set changes. */
const syncWatch = (tabId: string): void => {
  const s = tabs.get(tabId);
  const paths = s === undefined || s.target === null ? [] : s.docs.filter((d) => d.kind !== "loading" && d.kind !== "error").map((d) => d.path).sort();
  const key = s === undefined || s.target === null || paths.length === 0 ? "" : `${s.projectId}\0${editorTargetKey(s.target)}\0${paths.join("\0")}`;
  const cur = watches.get(tabId);
  if (cur?.key === key) return;
  cur?.stop();
  watches.delete(tabId);
  if (key === "" || s === undefined || s.target === null) return;
  const payload = { projectId: s.projectId, target: s.target, paths };
  const stop = onConnected((client) =>
    Stream.runForEach(client.EditorWatch(payload), (change) => Effect.sync(() => onDiskChange(tabId, change))).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) console.warn("[aftermath] editor watch ended");
        }),
      ),
    ),
  );
  watches.set(tabId, { key, stop });
};

// ---------------------------------------------------------------------------------------------
// Tree actions.
// ---------------------------------------------------------------------------------------------

const parentOf = (path: string): string => path.split("/").slice(0, -1).join("/");

export const createEntry = async (tabId: string, path: string, kind: "file" | "dir"): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const r = await call((c) => c.EditorCreate({ ...b, path, kind }));
  if (!r.ok) {
    say(tabId, errorText(r.error), "danger");
    return;
  }
  await loadDir(tabId, parentOf(path));
  void refreshStatus(tabId);
  if (kind === "file") openFile(tabId, path);
  else patch(tabId, (s) => ({ ...s, expanded: new Set(s.expanded).add(path) }));
};

export const renameEntry = async (tabId: string, from: string, to: string): Promise<void> => {
  const b = base(tabId);
  if (b === null || from === to) return;
  const r = await call((c) => c.EditorRename({ ...b, from, to }));
  if (!r.ok) {
    say(tabId, errorText(r.error), "danger");
    return;
  }
  // Open files under the old name follow it.
  patch(tabId, (s) => ({
    ...s,
    docs: s.docs.map((d) => (d.path === from || d.path.startsWith(`${from}/`) ? { ...d, path: to + d.path.slice(from.length) } : d)),
    active: s.active !== null && (s.active === from || s.active.startsWith(`${from}/`)) ? to + s.active.slice(from.length) : s.active,
    split: s.split !== null && (s.split === from || s.split.startsWith(`${from}/`)) ? to + s.split.slice(from.length) : s.split,
  }));
  // The views of `from` and of what is under it (`src/a`, `src/a/x.ts`; never `src/ab.ts`).
  const moved = viewKey(tabId, from);
  for (const key of [...views.keys()]) if (key === moved || key.startsWith(`${moved}/`)) views.delete(key);
  await refreshTree(tabId);
};

export const deleteEntry = async (tabId: string, path: string): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const r = await call((c) => c.EditorDelete({ ...b, path }));
  if (!r.ok) {
    say(tabId, errorText(r.error), "danger");
    return;
  }
  for (const d of get(tabId)?.docs ?? []) if (d.path === path || d.path.startsWith(`${path}/`)) closeFile(tabId, d.path);
  await refreshTree(tabId);
  const name = path.split("/").at(-1) ?? path;
  say(tabId, b.target.kind === "thread" ? `Deleted ${name}` : `Moved ${name} to the Trash`);
};

export const reveal = async (tabId: string, path: string, how: "reveal" | "open"): Promise<void> => {
  const b = base(tabId);
  if (b === null) return;
  const r = await call((c) => (how === "reveal" ? c.EditorReveal({ ...b, path }) : c.EditorOpenExternal({ ...b, path })));
  if (!r.ok) say(tabId, errorText(r.error), "danger");
};

// ---------------------------------------------------------------------------------------------
// Quick open and project search.
// ---------------------------------------------------------------------------------------------

export const listFiles = async (tabId: string): Promise<{ ok: true; paths: readonly string[] } | { ok: false; why: string }> => {
  const b = base(tabId);
  if (b === null) return { ok: false, why: "No checkout" };
  const r = await call((c) => c.EditorListFiles(b));
  return r.ok ? { ok: true, paths: r.value.paths } : { ok: false, why: errorText(r.error) };
};

export const setSearch = (tabId: string, f: (q: SearchState) => SearchState) => patch(tabId, (s) => ({ ...s, search: f(s.search) }));

export const runSearch = async (tabId: string): Promise<void> => {
  const b = base(tabId);
  const s = get(tabId);
  if (b === null || s === undefined || s.search.query.trim() === "") return;
  const q = s.search;
  setSearch(tabId, (x) => ({ ...x, running: true, error: null }));
  const r = await call((c) => c.EditorSearch({ ...b, query: q.query, regex: q.regex, caseSensitive: q.caseSensitive }));
  setSearch(tabId, (x) =>
    r.ok ? { ...x, running: false, results: r.value.matches, truncated: r.value.truncated, error: null } : { ...x, running: false, results: null, error: errorText(r.error) },
  );
};

/** A side tab closed: its state and watch go. */
export const dropEditorTab = (tabId: string): void => {
  watches.get(tabId)?.stop();
  watches.delete(tabId);
  pending.delete(tabId);
  for (const key of [...views.keys()]) if (key.startsWith(`${tabId}\0`)) views.delete(key);
  if (tabs.delete(tabId)) emit();
};

/** TEST ONLY: the store's view of a tab (diagnostics runs read it). */
export const editorTabSnapshot = (tabId: string): EditorTabState | undefined => tabs.get(tabId);
