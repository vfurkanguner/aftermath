import { Option, Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { DbError, NotFound } from "./errors.js";

/*
 * The dock: the saved panel layout and the project head shown in a panel header.
 * Browser-safe: Schema and RPC definitions only.
 */

/** The one `layouts` row the app keeps. */
export const LAYOUT_ID = "main";
/** Bumped when the envelope or the panel params change shape. */
export const LAYOUT_VERSION = 1;
/** The largest serialized layout the server stores. */
export const LAYOUT_MAX_BYTES = 262_144;
/** Quiet time after the last layout change before the renderer saves. */
export const LAYOUT_SAVE_DEBOUNCE_MS = 500;

/**
 * UI 6: `pinned` on every panel kind: the tab stays left in its group, shows its icon only, and
 * survives "Close others" / "Close tabs to the right" / "Close all". Optional and absent while
 * unpinned, so an older layout decodes unchanged and an older build ignores the key.
 */
const pinned = Schema.optionalKey(Schema.Boolean);

/**
 * The only thing persisted per panel. Phase 6 adds members (`board`). `LAYOUT_VERSION` stays 1:
 * a phase-4 layout decodes unchanged, and a phase-4 build prunes `terminal` as an unknown component.
 */
export const DockPanelParams = Schema.Union([
  /**
   * `worktree` (phase 10 T12): the draft's "Worktree" toggle, so its first send makes a worktree
   * chat. Optional: an older layout decodes unchanged, and an older build ignores the key.
   * `composerHidden` (here and on a thread): the chat's composer is folded into its floating
   * button, per tab. Optional and absent while shown, for the same reasons.
   */
  Schema.Struct({
    kind: Schema.Literal("draft"),
    projectId: Schema.NullOr(Schema.String),
    worktree: Schema.optionalKey(Schema.Boolean),
    /** A new bot before it has its job. */
    bot: Schema.optionalKey(Schema.Boolean),
    composerHidden: Schema.optionalKey(Schema.Boolean),
    pinned,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    projectId: Schema.String,
    threadId: Schema.String,
    reviewOpen: Schema.optionalKey(Schema.Boolean),
    composerHidden: Schema.optionalKey(Schema.Boolean),
    pinned,
  }),
  /** `title` (UI 6): the name the owner gave the tab with Rename; absent for the default name. */
  Schema.Struct({
    kind: Schema.Literal("terminal"),
    projectId: Schema.String,
    threadId: Schema.optionalKey(Schema.String),
    terminalId: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    pinned,
  }),
  /**
   * The singleton Usage panel (id `"usage"`, phase 5b): stateless, so it carries nothing else.
   * An older build prunes it as an unknown component.
   */
  Schema.Struct({ kind: Schema.Literal("usage"), pinned }),
  /**
   * The singleton Scheduled tasks and From terminal panels (UI 1, ids `"scheduled"` and
   * `"from-terminal"`): every project's, grouped inside, so they carry nothing else but a pin. An
   * older build prunes them as unknown components.
   */
  Schema.Struct({ kind: Schema.Literal("scheduled"), pinned }),
  Schema.Struct({ kind: Schema.Literal("from-terminal"), pinned }),
  /**
   * The singleton Docs panel (UI v2, id `"docs"`): every project's pages, grouped inside, so it
   * carries nothing else but a pin. An older build prunes it as an unknown component.
   */
  Schema.Struct({ kind: Schema.Literal("docs"), pinned }),
  /** UI v2: the singleton Pull requests panel (id `"prs"`), every project's. An older build prunes it. */
  Schema.Struct({ kind: Schema.Literal("prs"), pinned }),
  /** UI v2: the singleton Skills and Plugins panels (ids `"skills"`, `"plugins"`). An older build prunes them. */
  Schema.Struct({ kind: Schema.Literal("skills"), pinned }),
  Schema.Struct({ kind: Schema.Literal("plugins"), pinned }),
  /** The singleton Artifacts gallery (id `"artifacts"`), every project's. An older build prunes it. */
  Schema.Struct({ kind: Schema.Literal("artifacts"), pinned }),
  /** A project's kanban board (phase 6): panel id `board:${projectId}`. */
  Schema.Struct({ kind: Schema.Literal("board"), projectId: Schema.String, pinned }),
  /** A project's Source Control panel (git panel): panel id `scm:${projectId}`. An older build prunes it. */
  Schema.Struct({ kind: Schema.Literal("scm"), projectId: Schema.String, pinned }),
  /**
   * The singleton Settings panel (phase 9, id `SETTINGS_PANEL_ID`, `⌘,`). An older build prunes
   * it as an unknown component.
   */
  Schema.Struct({ kind: Schema.Literal("settings"), pinned }),
  /** An account's login/logout terminal (phase 9); an older build prunes it as unknown. */
  Schema.Struct({
    kind: Schema.Literal("account-terminal"),
    accountId: Schema.String,
    terminalId: Schema.optionalKey(Schema.String),
    pinned,
  }),
]);
export type DockPanelParams = typeof DockPanelParams.Type;

/** The Settings panel's singleton id and its shortcut id (phase 9). */
export const SETTINGS_PANEL_ID = "settings";
export const SETTINGS_SHORTCUT_ID = "settings";

const decodePanelParams = Schema.decodeUnknownOption(DockPanelParams);
/** Decodes a dockview panel's `params`; `null` when they are not a known panel. Never throws. */
export const decodeDockPanelParams = (u: unknown): DockPanelParams | null =>
  Option.getOrNull(decodePanelParams(u));

/** A versioned envelope; `dockview` is dockview's `SerializedDockview`, opaque to the server. */
export const DockLayout = Schema.Struct({
  version: Schema.Literal(LAYOUT_VERSION),
  dockview: Schema.Json,
});
export type DockLayout = typeof DockLayout.Type;

/**
 * What `SaveLayout` accepts: any numeric version, so a version this server does not write is
 * answered with `LayoutVersionUnsupported` rather than refused as an undecodable payload.
 */
export const SaveLayoutEnvelope = Schema.Struct({
  version: Schema.Number,
  dockview: Schema.Json,
});
export type SaveLayoutEnvelope = typeof SaveLayoutEnvelope.Type;

export const ProjectHead = Schema.Union([
  Schema.Struct({ state: Schema.Literal("branch"), name: Schema.String }),
  /** `sha` is an abbreviated commit id: 7 to 40 lowercase hex characters. */
  Schema.Struct({
    state: Schema.Literal("detached"),
    sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/)),
  }),
  Schema.Struct({ state: Schema.Literal("no-git") }),
  Schema.Struct({ state: Schema.Literal("missing") }),
]);
export type ProjectHead = typeof ProjectHead.Type;

/**
 * C2 §2: a project checkout's git status, for the board header. `dirty` counts the entries of
 * `git status --porcelain` (untracked folders as one, the app's own `.aftermath/` never).
 * `lastFetchAt` (epoch ms) is the last successful fetch (the app's or the owner's own `FETCH_HEAD`
 * write); `fetchError` is the app's last fetch failure since then, `null` once a fetch succeeds.
 * - `no-git`: not a git checkout (or git failed to answer); `unsafe-repo`: the project's `.git`
 *   is not in its checked shape (a linked worktree as the root, a planted `commondir`): no git runs.
 * - `unborn`: on a branch with no commits yet. `detached`: no branch, so no upstream lookup.
 * - `branch`: `upstream` is the `@{u}` short name (`origin/main`), `null` with none (or when its
 *   ref is gone); `remote` is `branch.<b>.remote` (`.` for a local upstream, which is never fetched).
 */
export const ProjectGitStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("no-git") }),
  /** AFT-601: which check of the `.git` failed and the command that fixes it. */
  Schema.Struct({ state: Schema.Literal("unsafe-repo"), detail: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("unborn"), branch: Schema.String, dirty: NonNegativeInt }),
  Schema.Struct({
    state: Schema.Literal("detached"),
    sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)),
    dirty: NonNegativeInt,
  }),
  Schema.Struct({
    state: Schema.Literal("branch"),
    branch: Schema.String,
    upstream: Schema.NullOr(Schema.String),
    /** An upstream is configured but its remote-tracking ref is gone (pruned): `upstream` is null. */
    upstreamGone: Schema.Boolean,
    remote: Schema.NullOr(Schema.String),
    ahead: NonNegativeInt,
    behind: NonNegativeInt,
    diverged: Schema.Boolean,
    dirty: NonNegativeInt,
    lastFetchAt: Schema.NullOr(NonNegativeInt),
    fetchError: Schema.NullOr(Schema.String),
  }),
]);
export type ProjectGitStatus = typeof ProjectGitStatus.Type;

/**
 * C2 §4: "Undo last sync" did not run; nothing moved. `reason` is the owner-facing why
 * ("nothing to undo", "main moved on since the sync", "2 changed — local changes", ...).
 */
export class GitUndoRefused extends Schema.TaggedError<GitUndoRefused>()("GitUndoRefused", {
  reason: Schema.String,
}) {}

/** `bytes` is the UTF-8 byte length of `JSON.stringify(layout)`, the whole envelope. */
export class LayoutTooLarge extends Schema.TaggedError<LayoutTooLarge>()("LayoutTooLarge", {
  bytes: NonNegativeInt,
  max: NonNegativeInt,
}) {}

/** A `SaveLayout` whose envelope version is not `LAYOUT_VERSION`; nothing is stored. */
export class LayoutVersionUnsupported extends Schema.TaggedError<LayoutVersionUnsupported>()(
  "LayoutVersionUnsupported",
  { version: Schema.Number, supported: Schema.Number },
) {}

export const DockRpcs = RpcGroup.make(
  /**
   * `null` when nothing has been saved yet. A stored row that does not parse, or whose
   * version is not `LAYOUT_VERSION`, is also returned as `null`; the next `SaveLayout`
   * overwrites it.
   */
  Rpc.make("GetLayout", {
    /** `hostId`: the layout of that paired host's window (kept on this Mac); absent: this Mac's own window. */
    payload: { hostId: Schema.optionalKey(Schema.String) },
    success: Schema.NullOr(DockLayout),
    /** `NotFound`: `hostId` is not a host id. */
    error: Schema.Union([NotFound, DbError]),
  }),
  /** Replaces the `LAYOUT_ID` row. Another envelope version fails with `LayoutVersionUnsupported`. */
  Rpc.make("SaveLayout", {
    payload: { layout: SaveLayoutEnvelope, hostId: Schema.optionalKey(Schema.String) },
    error: Schema.Union([NotFound, LayoutTooLarge, LayoutVersionUnsupported, DbError]),
  }),
  /**
   * A git failure (not installed, timeout, permissions) maps to `no-git`, never a defect. With
   * `threadId`, the head is that thread's workdir's (a card thread's worktree).
   */
  Rpc.make("GetProjectHead", {
    payload: { projectId: Schema.String, threadId: Schema.optionalKey(Schema.String) },
    success: ProjectHead,
    error: Schema.Union([NotFound, DbError]),
  }),
  /**
   * C2 §2: the project checkout's git status (always the project root, never a card worktree).
   * Local reads only, never a fetch. A git failure maps to `no-git`, never a defect.
   */
  Rpc.make("GetProjectGitStatus", {
    payload: { projectId: Schema.String },
    success: ProjectGitStatus,
    error: Schema.Union([NotFound, DbError]),
  }),
  /**
   * C2 §4 (owner only): undo the project's last sync. `git reset --keep` back to the sha the sync
   * moved from, under the git lock, only if the branch still points where the sync left it and
   * nothing is changed; logged as a move. Otherwise `GitUndoRefused` and nothing moves.
   */
  Rpc.make("UndoLastGitMove", {
    payload: { projectId: Schema.String },
    error: Schema.Union([GitUndoRefused, NotFound, DbError]),
  }),
  /**
   * C2 §5, §6 (owner only): the board's "Fetch now". Clears the pause background fetches take
   * after an auth failure or a timeout, fetches the upstream with the owner's credentials and
   * fast-forwards a clean checkout; replies once that sync is done. The outcome (a fetch error,
   * why nothing moved) reaches the board header with the next snapshot.
   */
  Rpc.make("FetchProjectNow", {
    payload: { projectId: Schema.String },
    error: Schema.Union([NotFound, DbError]),
  }),
);
