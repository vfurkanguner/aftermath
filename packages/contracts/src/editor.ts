import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { DbError, NotFound } from "./errors.js";

/*
 * The side panel's Editor (2026-12-10, "a simple IDE on the right side"): a file tree, CodeMirror
 * tabs, save, quick open and project search over one checkout — the project root or one of its
 * active worktrees. Browser-safe: Schema and RPC definitions only. Every RPC is owner-only
 * (`REMOTE_ACCESS`), as the git panel's are.
 *
 * Paths are relative to the checkout, `/`-separated, never absolute, never `..`. The server
 * resolves every one on every call (symlinks included) and refuses what lands outside the
 * checkout, inside its `.git`, or (for the project root) inside `.aftermath` (the card worktrees).
 */

/** A file larger than this opens read-only ("Open externally"); a save larger than this is refused. */
export const EDITOR_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Files the Editor shows though they are not text, and the largest it does. */
export const EDITOR_VIEWED = /\.(pdf|xlsx|xlsm)$/i;
export const EDITOR_VIEWED_MAX_BYTES = 32 * 1024 * 1024;
/** At most this many entries per directory listing (`truncated` past it). */
export const EDITOR_MAX_DIR_ENTRIES = 5_000;
/** Quick open lists at most this many paths (`truncated` past it). */
export const EDITOR_MAX_FILES = 50_000;
/** Project search returns at most this many matches (`truncated` past it). */
export const EDITOR_MAX_MATCHES = 500;
/** A search query longer than this is refused. */
export const EDITOR_MAX_QUERY = 1_000;
/** One watch stream follows at most this many files. */
export const EDITOR_MAX_WATCHED = 64;
/** A path longer than this is refused. */
export const EDITOR_MAX_PATH = 4_096;
/** Folders the tree and quick open never show (besides what `.gitignore` hides). */
export const EDITOR_HIDDEN_NAMES: ReadonlyArray<string> = [".git", "node_modules", ".aftermath"];
/** The editor re-reads git's status this often while visible (ms). */
export const EDITOR_STATUS_POLL_MS = 4_000;

/**
 * The project checkout, one of its active worktrees (a card's, or a worktree chat's), or wherever a
 * thread works: on the machine it runs on, which resolves it (`projectId` is not read then).
 */
export const EditorTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project") }),
  Schema.Struct({ kind: Schema.Literal("worktree"), worktreeId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: Schema.String }),
]);
export type EditorTarget = typeof EditorTarget.Type;

export const editorTargetKey = (t: EditorTarget): string => (t.kind === "project" ? "project" : t.kind === "thread" ? `thread:${t.threadId}` : `worktree:${t.worktreeId}`);

/** One checkout the picker offers. */
export const EditorTargetInfo = Schema.Struct({
  target: EditorTarget,
  /** "Project root", the card's title, or the worktree chat's title. */
  label: Schema.String,
  branch: Schema.NullOr(Schema.String),
  cardId: Schema.NullOr(Schema.String),
  /** A card whose agent (or test suite) runs now: writes are refused. */
  running: Schema.Boolean,
});
export type EditorTargetInfo = typeof EditorTargetInfo.Type;

export const EditorTargets = Schema.Struct({
  /** Where the chat works: its worktree, else the project root. */
  current: EditorTarget,
  targets: Schema.Array(EditorTargetInfo),
});
export type EditorTargets = typeof EditorTargets.Type;

export const EditorDirEntry = Schema.Struct({
  name: Schema.String,
  /** Relative to the checkout. */
  path: Schema.String,
  kind: Schema.Literals(["file", "dir"]),
});
export type EditorDirEntry = typeof EditorDirEntry.Type;

export const EditorDirListing = Schema.Struct({
  entries: Schema.Array(EditorDirEntry),
  truncated: Schema.Boolean,
});
export type EditorDirListing = typeof EditorDirListing.Type;

/** A changed file's dot in the tree, from git's porcelain status. */
export const EditorGitMark = Schema.Literals(["modified", "added", "deleted", "untracked", "renamed", "conflicted"]);
export type EditorGitMark = typeof EditorGitMark.Type;

export const EditorGitStatus = Schema.Struct({
  /** False outside a git repository (no dots). */
  git: Schema.Boolean,
  entries: Schema.Array(Schema.Struct({ path: Schema.String, mark: EditorGitMark })),
});
export type EditorGitStatus = typeof EditorGitStatus.Type;

/** A file as the editor reads it. `etag` names these exact bytes (a save sends it back). */
export const EditorFile = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), content: Schema.String, etag: Schema.String, size: NonNegativeInt }),
  /** Not UTF-8 text: shown read-only, with "Open externally". */
  Schema.Struct({ kind: Schema.Literal("binary"), etag: Schema.String, size: NonNegativeInt }),
  /** Over `EDITOR_MAX_FILE_BYTES`: shown read-only, with "Open externally". */
  Schema.Struct({ kind: Schema.Literal("too-large"), size: NonNegativeInt }),
]);
export type EditorFile = typeof EditorFile.Type;

export const EditorMatch = Schema.Struct({
  path: Schema.String,
  /** 1-based. */
  line: NonNegativeInt,
  /** 1-based, in characters. */
  column: NonNegativeInt,
  /** The line, cut to a readable length. */
  text: Schema.String,
});
export type EditorMatch = typeof EditorMatch.Type;

/** A watched file changed on disk: its new etag, or null once it is gone. */
export const EditorFileChange = Schema.Struct({
  path: Schema.String,
  etag: Schema.NullOr(Schema.String),
});
export type EditorFileChange = typeof EditorFileChange.Type;

export class EditorRefused extends Schema.TaggedError<EditorRefused>()("EditorRefused", {
  reason: Schema.Literals([
    /** The card's agent (or its test suite) runs in this worktree. */
    "agent-running",
    /** Outside the checkout, a symlink escape, `.git`, `.aftermath`, or a malformed path. */
    "bad-path",
    /** The checkout is gone (removed worktree, missing folder). */
    "missing",
    "not-found",
    "exists",
    /** The file changed on disk since it was read (`ifMatch` no longer matches). */
    "conflict",
    "too-large",
    "binary",
    "bad-query",
    "io",
  ]),
  message: Schema.String,
}) {}

const Errors = Schema.Union([EditorRefused, NotFound, DbError]);
const Base = { projectId: Schema.String, target: EditorTarget };

/** At most this many linked cards come back for one doc (the newest first). */
export const DOC_LINKED_CARDS_MAX = 20;

/**
 * Docs (UI v3 P8c): who last edited a page and the cards that mention it. `editedBy`: the last
 * commit that touched the file (`name` is its author), or, when the file has changes not committed
 * yet, `uncommitted` with the file's own time (`name` is null: edited on this machine); null when
 * git knows nothing of it. `at` is Unix milliseconds. `linkedCards`: the project's cards whose title
 * or description names the page's path.
 */
export const DocInfo = Schema.Struct({
  editedBy: Schema.NullOr(Schema.Struct({ name: Schema.NullOr(Schema.String), at: Schema.Number, uncommitted: Schema.Boolean })),
  linkedCards: Schema.Array(
    Schema.Struct({ cardId: Schema.String, key: Schema.String, title: Schema.String, column: Schema.String }),
  ),
});
export type DocInfo = typeof DocInfo.Type;

/** Paths (or command names) one inspect call may ask about. */
export const CHAT_PATHS_MAX = 64;

/**
 * Where a chat path is read from: the thread's checkout (its worktree, else its project's root);
 * without a thread, the project's root.
 */
export const PathScope = Schema.Struct({ projectId: Schema.NullOr(Schema.String), threadId: Schema.NullOr(Schema.String) });
export type PathScope = typeof PathScope.Type;

/** One inspected chat path. */
export const ChatPathInfo = Schema.Struct({
  /** The text asked about, as sent. */
  path: Schema.String,
  /** null: nothing there (or not a path this app will act on). */
  kind: Schema.NullOr(Schema.Literals(["file", "dir"])),
  /** False for apps, scripts, installers and executables (and symlinks to them): Show in Finder only. */
  openable: Schema.Boolean,
  /** A text file inside the chat's checkout: its checkout-relative path, for the Editor. */
  editorPath: Schema.NullOr(Schema.String),
});
export type ChatPathInfo = typeof ChatPathInfo.Type;

export const EditorRpcs = RpcGroup.make(
  /** The checkouts the picker offers, and the one the chat (`threadId`) works in. */
  Rpc.make("EditorTargets", {
    payload: { projectId: Schema.String, threadId: Schema.optionalKey(Schema.String) },
    success: EditorTargets,
    error: Errors,
  }),
  /** One directory, lazily: `.gitignore`d entries and `EDITOR_HIDDEN_NAMES` left out; folders first. */
  Rpc.make("EditorListDir", { payload: { ...Base, path: Schema.String }, success: EditorDirListing, error: Errors }),
  Rpc.make("EditorGitStatus", { payload: Base, success: EditorGitStatus, error: Errors }),
  /** Every file quick open can offer (tracked and untracked, `.gitignore` respected). */
  Rpc.make("EditorListFiles", {
    payload: Base,
    success: Schema.Struct({ paths: Schema.Array(Schema.String), truncated: Schema.Boolean }),
    error: Errors,
  }),
  Rpc.make("EditorReadFile", { payload: { ...Base, path: Schema.String }, success: EditorFile, error: Errors }),
  /** A PDF or a spreadsheet file whole, to look at (`EDITOR_VIEWED`). */
  Rpc.make("EditorReadBytes", { payload: { ...Base, path: Schema.String }, success: Schema.Struct({ bytes: Schema.Uint8ArrayFromBase64 }), error: Errors }),
  /** Docs: the page's last editor and the cards that mention it (`DocInfo`). */
  Rpc.make("EditorDocInfo", { payload: { ...Base, path: Schema.String }, success: DocInfo, error: Errors }),
  /**
   * Writes the whole file. `ifMatch`: the etag it was read with (`conflict` when the file changed
   * since); null creates it (`exists` when it is there). Refused while the card's agent runs.
   */
  Rpc.make("EditorWriteFile", {
    payload: { ...Base, path: Schema.String, content: Schema.String, ifMatch: Schema.NullOr(Schema.String) },
    success: Schema.Struct({ etag: Schema.String }),
    error: Errors,
  }),
  Rpc.make("EditorCreate", {
    payload: { ...Base, path: Schema.String, kind: Schema.Literals(["file", "dir"]) },
    error: Errors,
  }),
  Rpc.make("EditorRename", { payload: { ...Base, from: Schema.String, to: Schema.String }, error: Errors }),
  /** To the Trash, never unlinked. */
  Rpc.make("EditorDelete", { payload: { ...Base, path: Schema.String }, error: Errors }),
  /** Shows the file in Finder on the Mac the server runs on. */
  Rpc.make("EditorReveal", { payload: { ...Base, path: Schema.String }, error: Errors }),
  /** Opens the file in its default app on the Mac the server runs on ("Open externally"). */
  Rpc.make("EditorOpenExternal", { payload: { ...Base, path: Schema.String }, error: Errors }),
  /** ripgrep over the checkout (`.gitignore` respected), at most `EDITOR_MAX_MATCHES`. */
  Rpc.make("EditorSearch", {
    payload: { ...Base, query: Schema.String, regex: Schema.Boolean, caseSensitive: Schema.Boolean },
    success: Schema.Struct({ matches: Schema.Array(EditorMatch), truncated: Schema.Boolean }),
    error: Errors,
  }),
  /**
   * Chat paths: which of `paths` (inline code an agent wrote: absolute, `~/…`, or relative to the
   * chat's checkout) exist, and what may be done with each. Agent text is untrusted: nothing is
   * acted on here, and `EditorOpenPath` checks again.
   */
  Rpc.make("EditorInspectPaths", {
    payload: { ...PathScope.fields, paths: Schema.Array(Schema.String).check(Schema.isMaxLength(CHAT_PATHS_MAX)) },
    success: Schema.Array(ChatPathInfo),
    error: Errors,
  }),
  /**
   * Opens a chat path in its default app (a folder in Finder), or shows it in Finder, on the Mac
   * the server runs on. Refused (`bad-path`) to open an app, script or installer, or a symlink to one.
   */
  Rpc.make("EditorOpenPath", {
    payload: { ...PathScope.fields, path: Schema.String, how: Schema.Literals(["open", "reveal"]) },
    error: Errors,
  }),
  /** Of `names` (command words), those that are an executable on the owner's login PATH (or an absolute / `~/` executable). */
  Rpc.make("EditorKnownCommands", {
    payload: { names: Schema.Array(Schema.String).check(Schema.isMaxLength(CHAT_PATHS_MAX)) },
    success: Schema.Array(Schema.String),
    error: Errors,
  }),
  /** Emits whenever one of `paths` changes on disk (whoever wrote it). Re-subscribe to change the set. */
  Rpc.make("EditorWatch", {
    payload: { ...Base, paths: Schema.Array(Schema.String) },
    success: EditorFileChange,
    error: Errors,
    stream: true,
  }),
);

/** Endings that make a bare `name.<end>:<n>` a host and port (`example.com:443`), not a file. */
const HOST_ENDINGS = new Set(["com", "org", "net", "io", "dev", "co", "local", "internal", "localhost"]);

/** A bare name (no folder) that reads as a host: an IP (`127.0.0.1`) or a domain. */
const looksLikeHost = (path: string): boolean => {
  if (path.includes("/")) return false;
  const parts = path.split(".");
  return parts.every((p) => /^\d+$/.test(p)) || HOST_ENDINGS.has(parts.at(-1)!.toLowerCase());
};

/**
 * `path:line` (or `path:line:col`) as an agent writes it: a relative path with an extension or a
 * slash, then the 1-based line. Not a URL, not absolute, not a host and port. Returns null when
 * `text` is not one.
 */
export const parsePathLine = (text: string): { path: string; line: number; column: number | null } | null => {
  const m = /^(?:\.\/)?((?:[\w.@+-]+\/)*[\w.@+-]*\.[\w+-]+|(?:[\w.@+-]+\/)+[\w.@+-]+)(?::(\d+)(?::(\d+))?|#L(\d+))$/.exec(text.trim());
  if (m === null) return null;
  const path = m[1]!;
  if (path.split("/").some((p) => p === ".." || p === "")) return null;
  if (looksLikeHost(path)) return null;
  const line = Number(m[2] ?? m[4]);
  if (!Number.isSafeInteger(line) || line < 1) return null;
  const column = m[3] === undefined ? null : Number(m[3]);
  return { path, line, column: column !== null && column >= 1 ? column : null };
};

/** Longest text taken as a chat path. */
const CHAT_PATH_MAX_CHARS = 1_024;
/** Characters no chat path is matched with: shell syntax, globs, quotes, control characters. */
const NOT_A_PATH = /[\x00-\x1f\x7f*?$`'"<>|;&{}[\]\\]/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** A relative path: a slash, or a `name.ext` with no spaces. */
const RELATIVE = /^(?:\.{1,2}\/)?[\w.@+-]+(?:\/[\w.@+ -]+)*\/?$/;
const NAME_DOT_EXT = /^[\w@+-][\w.@+-]*\.[A-Za-z0-9]+$/;

/**
 * Inline code that reads as a file or folder path, normalised for a lookup: absolute (`/…`),
 * home (`~` or `~/…`), or relative (with a slash, or a `name.ext`). Never a URL, a glob, shell
 * syntax or a `path:line` (that one opens the Editor at the line). Only a candidate: whether
 * anything is there is asked of the server. Returns null when `text` is not one.
 */
export const chatPathCandidate = (text: string): string | null => {
  const t = text.trim();
  if (t === "" || t.length > CHAT_PATH_MAX_CHARS || NOT_A_PATH.test(t)) return null;
  if (HAS_SCHEME.test(t) || t.startsWith("//")) return null;
  if (t.startsWith("/")) return t;
  if (t === "~" || t.startsWith("~/")) return t;
  if (t.startsWith("~") || t.includes(":")) return null;
  if (!RELATIVE.test(t)) return null;
  if (!t.includes("/") && !NAME_DOT_EXT.test(t)) return null;
  // `example.com`, `127.0.0.1`: hosts, not files.
  if (!t.includes("/") && looksLikeHost(t)) return null;
  return t;
};
