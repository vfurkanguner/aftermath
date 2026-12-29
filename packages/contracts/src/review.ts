import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { DbError, NotFound } from "./errors.js";

/*
 * The review pane's diff. Browser-safe: Schema and RPC definitions only. Diff logs carry a
 * reason tag and counts, never a path or patch text.
 */

export const DIFF_MAX_FILES = 1000;
export const DIFF_FILE_MAX_BYTES = 262_144;
export const DIFF_TOTAL_MAX_BYTES = 2_097_152;
export const DIFF_UNTRACKED_MAX_BYTES = 8_388_608;
export const DIFF_GIT_TIMEOUT_MS = 10_000;
export const DIFF_REFRESH_COALESCE_MS = 300;
export const DIFF_FOCUS_REFRESH_MS = 2_000;

export const DiffBase = Schema.Union([
  /** `sha` is null when the repository has no commit yet. */
  Schema.Struct({ kind: Schema.Literal("head"), sha: Schema.NullOr(Schema.String) }),
  /**
   * A worktree thread's diff (phase 6): against the commit its branch was cut from. `baseRef`
   * is null when the root was detached at that point.
   */
  Schema.Struct({
    kind: Schema.Literal("branch-point"),
    branch: Schema.String,
    baseRef: Schema.NullOr(Schema.String),
    sha: Schema.String,
  }),
]);
export type DiffBase = typeof DiffBase.Type;

/** `files` counts every changed file, including those whose patch is omitted. */
export const DiffTotals = Schema.Struct({
  files: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  /** True when some file's line counts are unknown. */
  approximate: Schema.Boolean,
});
export type DiffTotals = typeof DiffTotals.Type;

export const DiffFile = Schema.Struct({
  path: Schema.String,
  oldPath: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["added", "modified", "deleted", "renamed", "type-changed", "unmerged"]),
  kind: Schema.Literals(["text", "binary", "symlink", "submodule", "nested-repo", "too-large"]),
  additions: Schema.NullOr(NonNegativeInt),
  deletions: Schema.NullOr(NonNegativeInt),
  patch: Schema.NullOr(Schema.String),
  /** `not-requested`: GetDiff was asked for a subset of paths and this file was not in it. */
  omitted: Schema.optionalKey(Schema.Literals(["file-too-large", "total-cap", "not-requested"])),
});
export type DiffFile = typeof DiffFile.Type;

export const DiffSummary = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("ok"),
    base: DiffBase,
    totals: DiffTotals,
    /** ISO timestamp of when the server computed this summary. */
    computedAt: Schema.String,
  }),
  Schema.Struct({ state: Schema.Literal("no-git") }),
  Schema.Struct({ state: Schema.Literal("missing") }),
]);
export type DiffSummary = typeof DiffSummary.Type;

export const DiffResult = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("ok"),
    base: DiffBase,
    totals: DiffTotals,
    files: Schema.Array(DiffFile),
    omittedFiles: NonNegativeInt,
  }),
  Schema.Struct({ state: Schema.Literal("no-git") }),
  Schema.Struct({ state: Schema.Literal("missing") }),
]);
export type DiffResult = typeof DiffResult.Type;

export class DiffFailed extends Schema.TaggedError<DiffFailed>()("DiffFailed", {
  reason: Schema.Literals([
    "timeout",
    "git-error",
    "output-too-large",
    "git-missing",
    /** A partial clone on a git too old for GIT_NO_LAZY_FETCH: refused rather than fetch. */
    "unsupported-repo",
  ]),
}) {}

/**
 * Which base a diff is read against. `default`: the thread's own (a worktree thread's branch
 * point, else HEAD); `head`: HEAD of the thread's checkout, i.e. only what is not committed yet.
 */
export const DiffBaseChoice = Schema.Literals(["default", "head"]);
export type DiffBaseChoice = typeof DiffBaseChoice.Type;

export const ReviewRpcs = RpcGroup.make(
  Rpc.make("GetDiffSummary", {
    payload: {
      threadId: Schema.String,
      base: Schema.optionalKey(DiffBaseChoice),
      /** One repository of a thread that may change several; absent: the totals of all of them. */
      repo: Schema.optionalKey(Schema.String),
    },
    success: DiffSummary,
    error: Schema.Union([NotFound, DiffFailed, DbError]),
  }),
  Rpc.make("GetDiff", {
    payload: {
      threadId: Schema.String,
      base: Schema.optionalKey(DiffBaseChoice),
      /** One repository of a thread that may change several; absent: the project's own. */
      repo: Schema.optionalKey(Schema.String),
      /**
       * Only these files get a patch (the visible ones first); every changed file is still
       * listed. Absent: every listed file. At most DIFF_MAX_FILES paths.
       */
      paths: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(DIFF_MAX_FILES))),
    },
    success: DiffResult,
    error: Schema.Union([NotFound, DiffFailed, DbError]),
  }),
);
