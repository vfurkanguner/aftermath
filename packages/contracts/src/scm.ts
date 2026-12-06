import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { DbError, NotFound } from "./errors.js";
import { DiffFile } from "./review.js";

/*
 * Git panel (spec `2026-12-06-git-panel-design.md`): the owner's Source Control panel. Browser-safe:
 * Schema and RPC definitions only. Every RPC is owner-only (`REMOTE_ACCESS`).
 */

/** At most this many status entries are listed (`truncated` past it). */
export const SCM_MAX_ENTRIES = 5_000;
/** At most this many paths per stage / unstage / discard. */
export const SCM_MAX_PATHS = 5_000;
/** A commit message longer than this is refused. */
export const SCM_MESSAGE_MAX = 65_536;
/** The Undo stack lists this many entries per target. */
export const SCM_UNDO_LIST = 20;
/** The panel re-reads its status this often while visible (ms). */
export const SCM_POLL_MS = 4_000;

/** The project checkout, or a card's worktree. */
export const ScmTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project") }),
  Schema.Struct({ kind: Schema.Literal("card"), cardId: Schema.String }),
]);
export type ScmTarget = typeof ScmTarget.Type;

/**
 * One `status --porcelain=v2` entry. `x` is the index side, `y` the worktree side (`.` unchanged;
 * `M A D R C T U`; `?` both for untracked). `origPath`: a rename's source.
 */
export const ScmEntry = Schema.Struct({
  path: Schema.String,
  origPath: Schema.optionalKey(Schema.String),
  x: Schema.String,
  y: Schema.String,
  kind: Schema.Literals(["ordinary", "renamed", "unmerged", "untracked"]),
  submodule: Schema.Boolean,
});
export type ScmEntry = typeof ScmEntry.Type;

/** The branch lines of the same status call. `oid` null: no commit yet; `branch` null: detached. */
export const ScmBranchHeader = Schema.Struct({
  oid: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  upstream: Schema.NullOr(Schema.String),
  ahead: NonNegativeInt,
  behind: NonNegativeInt,
  upstreamGone: Schema.Boolean,
});
export type ScmBranchHeader = typeof ScmBranchHeader.Type;

export const ScmStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("ok"),
    header: ScmBranchHeader,
    entries: Schema.Array(ScmEntry),
    truncated: Schema.Boolean,
    /** Null: writes allowed. Otherwise why not, in the owner's words ("An agent is running on this card"). */
    writeBlock: Schema.NullOr(Schema.String),
    /** Whether the owner's git hooks run on commit here (`off` in card worktrees). */
    hooks: Schema.Literals(["owner", "off"]),
    /** Cards queued to land on this branch (C3); the project checkout only, else 0. */
    queuedMerges: NonNegativeInt,
  }),
  Schema.Struct({ state: Schema.Literal("no-git") }),
  Schema.Struct({ state: Schema.Literal("unsafe-repo") }),
  Schema.Struct({ state: Schema.Literal("missing") }),
]);
export type ScmStatus = typeof ScmStatus.Type;

export const ScmUndoEntry = Schema.Struct({
  id: Schema.Number,
  kind: Schema.Literals(["commit", "discard"]),
  /** "Commit “fix x” on main", "Discard 3 files". */
  label: Schema.String,
  /** Epoch ms. */
  at: Schema.Number,
  undone: Schema.Boolean,
});
export type ScmUndoEntry = typeof ScmUndoEntry.Type;

export const ScmBranch = Schema.Struct({
  name: Schema.String,
  current: Schema.Boolean,
  upstream: Schema.NullOr(Schema.String),
  /** Epoch ms of the tip commit. */
  committedAt: Schema.Number,
});
export type ScmBranch = typeof ScmBranch.Type;

/** A card with a live worktree: a target the panel offers. */
export const ScmCardTarget = Schema.Struct({
  cardId: Schema.String,
  title: Schema.String,
  column: Schema.String,
  /** An agent (or a test suite) is running on it: view only. */
  running: Schema.Boolean,
});
export type ScmCardTarget = typeof ScmCardTarget.Type;

/** An owner action git (or the panel's own checks) refused; `message` is for the owner, paths scrubbed. */
export class ScmRefused extends Schema.TaggedError<ScmRefused>()("ScmRefused", {
  reason: Schema.Literals([
    "agent-running",
    "no-git",
    "bad-path",
    "nothing-staged",
    "empty-message",
    "busy",
    "changed",
    "diverged",
    "no-upstream",
    "no-remote",
    "refused-url",
    "rejected",
    "auth",
    "timeout",
    "not-allowed",
    "git-error",
  ]),
  message: Schema.String,
}) {}

const Paths = Schema.Array(Schema.String).check(Schema.isMaxLength(SCM_MAX_PATHS));
const Errors = Schema.Union([ScmRefused, NotFound, DbError]);
const Base = { projectId: Schema.String, target: ScmTarget };

export const ScmRpcs = RpcGroup.make(
  Rpc.make("ScmGetStatus", { payload: Base, success: ScmStatus, error: Errors }),
  Rpc.make("ScmTargets", { payload: { projectId: Schema.String }, success: Schema.Array(ScmCardTarget), error: Errors }),
  Rpc.make("ScmFileDiff", {
    payload: { ...Base, path: Schema.String, side: Schema.Literals(["staged", "unstaged"]) },
    success: DiffFile,
    error: Errors,
  }),
  Rpc.make("ScmStage", { payload: { ...Base, paths: Paths }, error: Errors }),
  Rpc.make("ScmUnstage", { payload: { ...Base, paths: Paths }, error: Errors }),
  /** Snapshot first (undoable), then back to the index; untracked files go to the Trash. */
  Rpc.make("ScmDiscard", { payload: { ...Base, paths: Paths }, error: Errors }),
  Rpc.make("ScmCommit", {
    payload: { ...Base, message: Schema.String },
    success: Schema.Struct({ sha: Schema.String }),
    error: Errors,
  }),
  Rpc.make("ScmUndoList", { payload: Base, success: Schema.Array(ScmUndoEntry), error: Errors }),
  /** Undoes the entry; only the target's newest entry not yet undone. */
  Rpc.make("ScmUndo", { payload: { ...Base, id: Schema.Number }, error: Errors }),
  Rpc.make("ScmBranches", { payload: { projectId: Schema.String }, success: Schema.Array(ScmBranch), error: Errors }),
  Rpc.make("ScmSwitchBranch", {
    payload: { projectId: Schema.String, branch: Schema.String, create: Schema.Boolean },
    error: Errors,
  }),
  /** Never forced. Publishes (sets the upstream) when the branch has none. */
  Rpc.make("ScmPush", { payload: Base, success: Schema.Struct({ message: Schema.String }), error: Errors }),
  /** Fetch, then fast-forward only. */
  Rpc.make("ScmPull", { payload: Base, success: Schema.Struct({ message: Schema.String }), error: Errors }),
  Rpc.make("ScmFetch", { payload: Base, success: Schema.Struct({ message: Schema.String }), error: Errors }),
);
