import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt, WORKTREE_ORIGINS } from "./domain.js";
import { DbError, NotFound } from "./errors.js";
import { ForgePlace } from "./forges.js";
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

/** What git stopped in the middle of. */
export const ScmOperation = Schema.Literals(["merge", "rebase", "cherry-pick", "revert"]);
export type ScmOperation = typeof ScmOperation.Type;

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
    /** The merge, rebase, cherry-pick or revert in progress; absent when none is (or from an older server). */
    operation: Schema.optionalKey(ScmOperation),
    /** The name git signs commits with here (`user.name`); absent when none is set. */
    author: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ state: Schema.Literal("no-git") }),
  /** AFT-601: which check of the `.git` failed and the command that fixes it. */
  Schema.Struct({ state: Schema.Literal("unsafe-repo"), detail: Schema.optionalKey(Schema.String) }),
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

/**
 * UI v3 Branches (P8b): one local or remote branch with where it stands. `ahead`/`behind`: against
 * its upstream (null: none, or the upstream is gone); `aheadBase`/`behindBase`: against the
 * repository's base branch (`ScmBranchDetails.base`; null for the base itself or when there is none).
 */
export const ScmBranchDetail = Schema.Struct({
  /** Short name: `main`, `origin/main`. */
  name: Schema.String,
  remote: Schema.Boolean,
  current: Schema.Boolean,
  upstream: Schema.NullOr(Schema.String),
  upstreamGone: Schema.Boolean,
  ahead: Schema.NullOr(NonNegativeInt),
  behind: Schema.NullOr(NonNegativeInt),
  aheadBase: Schema.NullOr(NonNegativeInt),
  behindBase: Schema.NullOr(NonNegativeInt),
  /** The tip commit's author name, subject and time (epoch ms). */
  author: Schema.String,
  subject: Schema.String,
  committedAt: Schema.Number,
  /** A card's branch (`aftermath/…`): checked out by its card's worktree, never here. */
  card: Schema.Boolean,
  /** A local branch checked out in a worktree: that worktree's path (absent: checked out nowhere). */
  worktreePath: Schema.optionalKey(Schema.String),
  /** With `worktreePath`: the worktree is the repository's main checkout. */
  mainCheckout: Schema.optionalKey(Schema.Boolean),
});
export type ScmBranchDetail = typeof ScmBranchDetail.Type;
/** Ahead/behind against the base is counted for at most this many branches (newest first). */
export const SCM_BRANCH_DETAIL_MAX = 200;

export const ScmBranchDetails = Schema.Struct({
  /** The ref the `*Base` counts compare to (`origin/main`, `main`); null when the repository has none. */
  base: Schema.NullOr(Schema.String),
  branches: Schema.Array(ScmBranchDetail),
  /** More branches than `SCM_BRANCH_DETAIL_MAX`: the oldest are left out. */
  truncated: Schema.Boolean,
});
export type ScmBranchDetails = typeof ScmBranchDetails.Type;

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
    /** Part 2: the ✨ draft's model call failed. */
    "model-error",
    /** Part 2: `gh` is missing, signed out or failed. */
    "gh",
  ]),
  message: Schema.String,
}) {}

// ---------------------------------------------------------------------------------------------
// Part 2 (spec `2026-12-07-git-panel-part-2-design.md`): S4–S8.
// ---------------------------------------------------------------------------------------------

/** ✨ drafts read at most this much of the staged diff. */
export const SCM_DRAFT_DIFF_MAX = 50_000;
/** The Git page re-reads its pull requests and issues this often while visible (ms). */
export const SCM_PR_POLL_MS = 60_000;
/** History pages are at most this long. */
export const SCM_LOG_PAGE_MAX = 200;
/** History lists at most this many commits. */
export const SCM_LOG_MAX = 5_000;
/** A conflict side larger than this is not sent (`tooLarge`). */
export const SCM_CONFLICT_SIDE_MAX = 1_000_000;

export const ScmFileDiffResult = Schema.Struct({
  file: DiffFile,
  /** The rendered patch's hash; a selection is applied only while the diff still has it. */
  patchHash: Schema.String,
});
export type ScmFileDiffResult = typeof ScmFileDiffResult.Type;

const LineNumbers = Schema.Array(NonNegativeInt).check(Schema.isMaxLength(100_000));
export const ScmLineSelection = Schema.Struct({ old: LineNumbers, new: LineNumbers });

/** UI v2 Pull requests: which of the owner's pull requests the screen lists. */
export const ScmPrListState = Schema.Literals(["open", "merged", "closed"]);
export type ScmPrListState = typeof ScmPrListState.Type;
/** UI v3 Git page: whose pull requests (`me`, the default: the owner's; `anyone`: everyone's). */
export const ScmPrAuthor = Schema.Literals(["me", "anyone"]);
export type ScmPrAuthor = typeof ScmPrAuthor.Type;
/** UI v3 Git page: whose issues (absent: everyone's; `assigned`: assigned to the owner; `created`: opened by the owner). */
export const ScmIssueFilter = Schema.Literals(["assigned", "created"]);
export type ScmIssueFilter = typeof ScmIssueFilter.Type;
/** At most this many pull requests per project and state. */
export const SCM_PR_LIST_LIMIT = 50;

/** A project whose pull requests or issues could not be read, with why; `connect`: its place needs an account first. */
const ScmUnavailable = Schema.Struct({ projectId: Schema.String, projectName: Schema.String, hint: Schema.String, connect: Schema.optionalKey(ForgePlace) });

/** One pull request of the owner's, from `gh pr list` in its project's checkout. */
export const ScmPrListItem = Schema.Struct({
  projectId: Schema.String,
  projectName: Schema.String,
  number: NonNegativeInt,
  url: Schema.String,
  title: Schema.String,
  head: Schema.String,
  base: Schema.String,
  /** OPEN, CLOSED, MERGED. */
  prState: Schema.String,
  isDraft: Schema.Boolean,
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or "". */
  reviewDecision: Schema.String,
  /** MERGEABLE, CONFLICTING, UNKNOWN. */
  mergeable: Schema.String,
  /** The checks' rollup: none reported, all passed, some failed (`failing` of them), some still running. */
  checks: Schema.Literals(["none", "passing", "failing", "pending"]),
  failing: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  /** ISO time of the last update. */
  updatedAt: Schema.String,
  /** ISO time it was opened (Newest / Oldest); "" from a server that does not read it. */
  createdAt: Schema.optionalKey(Schema.String),
  /** Its head branch is one of the project's card branches: an agent opened it. */
  byAgent: Schema.Boolean,
  /** UI v3: the author's login ("" when gh gives none; absent from a server that does not read it). */
  author: Schema.optionalKey(Schema.String),
  /** Git page: the author's name on GitHub, when they gave one. */
  authorName: Schema.optionalKey(Schema.String),
  /** Git page: how many comments it has (absent from a server or gh that does not say). */
  comments: Schema.optionalKey(NonNegativeInt),
  /** Git page: who reviewed it or was asked to, logins (a team by its name); absent when unknown. */
  reviewers: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Git page: a review of it is asked of the owner ("Needs your review"); false when it is asked of
   * others only; absent when gh could not say (an open pull request then reads as asking the owner).
   */
  reviewRequested: Schema.optionalKey(Schema.Boolean),
});
export type ScmPrListItem = typeof ScmPrListItem.Type;

export const ScmPrList = Schema.Struct({
  items: Schema.Array(ScmPrListItem),
  /** Projects whose pull requests could not be read (no `gh`, signed out, not on GitHub), with why. */
  unavailable: Schema.Array(ScmUnavailable),
});
export type ScmPrList = typeof ScmPrList.Type;

/** A login and the name behind it ("" when GitHub gives none). */
const ScmPerson = { login: Schema.String, name: Schema.String };

export const ScmPrCheck = Schema.Struct({
  /** "e2e / sign-in". */
  name: Schema.String,
  state: Schema.Literals(["passed", "failed", "running", "skipped"]),
  /** Seconds it ran for, once done. */
  seconds: Schema.optionalKey(NonNegativeInt),
  /** Its page ("" when there is none). */
  url: Schema.String,
  /** The run and job (a pipeline and its job), digits only; absent for checks of other services (no log, no rerun). */
  runId: Schema.optionalKey(Schema.String),
  jobId: Schema.optionalKey(Schema.String),
});
export type ScmPrCheck = typeof ScmPrCheck.Type;

/** What was said on a pull request, oldest first: its description, comments and reviews. */
export const ScmPrRemark = Schema.Struct({
  ...ScmPerson,
  kind: Schema.Literals(["opened", "comment", "review"]),
  /** A review's: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED. */
  review: Schema.optionalKey(Schema.String),
  body: Schema.String,
  /** ISO time. */
  at: Schema.String,
});
export type ScmPrRemark = typeof ScmPrRemark.Type;

export const SCM_MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export const ScmMergeMethod = Schema.Literals(SCM_MERGE_METHODS);
export type ScmMergeMethod = typeof ScmMergeMethod.Type;

/** One pull request, for its page. */
export const ScmPrDetail = Schema.Struct({
  number: NonNegativeInt,
  url: Schema.String,
  title: Schema.String,
  ...ScmPerson,
  head: Schema.String,
  base: Schema.String,
  /** The head commit shown: a merge is refused by GitHub once it moved. */
  headSha: Schema.String,
  /** The head branch lives in someone's fork (it is never deleted from here). */
  fork: Schema.Boolean,
  byAgent: Schema.Boolean,
  /** OPEN, CLOSED, MERGED. */
  prState: Schema.String,
  isDraft: Schema.Boolean,
  /** MERGEABLE, CONFLICTING, UNKNOWN. */
  mergeable: Schema.String,
  /** GitHub refuses the merge for now (a rule of the repository is not met). */
  blocked: Schema.Boolean,
  createdAt: Schema.String,
  remarks: Schema.Array(ScmPrRemark),
  checks: Schema.Array(ScmPrCheck),
  /** Each reviewer's latest word: APPROVED, CHANGES_REQUESTED, COMMENTED, or REQUESTED while waited for. */
  reviewers: Schema.Array(Schema.Struct({ ...ScmPerson, state: Schema.String })),
  files: NonNegativeInt,
  commits: Schema.Array(Schema.Struct({ sha: Schema.String, subject: Schema.String, author: Schema.String, at: Schema.String })),
  /** The ways the repository lets a pull request be merged, the usual one first. */
  methods: Schema.Array(ScmMergeMethod),
});
export type ScmPrDetail = typeof ScmPrDetail.Type;

/** What "New pull request" starts from. */
export const ScmPrStart = Schema.Struct({
  head: Schema.String,
  base: Schema.String,
  /** The local branches it can come from and the remote's branches it can go into. */
  heads: Schema.Array(Schema.String),
  bases: Schema.Array(Schema.String),
  /** Commits and changed files between the two. */
  commits: NonNegativeInt,
  files: NonNegativeInt,
  /** The newest commit's subject (the title until one is written). */
  subject: Schema.String,
  /** Who can be asked for a review; absent when gh could not say. */
  people: Schema.optionalKey(Schema.Array(Schema.Struct(ScmPerson))),
  /** An open pull request of this branch, when there is one already. */
  existing: Schema.optionalKey(NonNegativeInt),
  /** Why one cannot be opened now; `connect`: the place needs an account first. */
  hint: Schema.optionalKey(Schema.String),
  connect: Schema.optionalKey(ForgePlace),
  /** Where it opens, when that is not GitHub. */
  place: Schema.optionalKey(Schema.String),
});
export type ScmPrStart = typeof ScmPrStart.Type;

/** A check's log is cut to its last this many characters. */
export const SCM_CHECK_LOG_MAX = 200_000;
/** A pull request's title and text are at most this long. */
export const SCM_PR_TITLE_MAX = 256;
export const SCM_PR_BODY_MAX = 60_000;

/** UI v3 Issues: which of a repository's issues the screen lists. */
export const ScmIssueListState = Schema.Literals(["open", "closed"]);
export type ScmIssueListState = typeof ScmIssueListState.Type;
/** At most this many issues per project and state. */
export const SCM_ISSUE_LIST_LIMIT = 50;

/** One issue of a project's repository (everyone's, not only the owner's), from `gh issue list`. */
export const ScmIssueListItem = Schema.Struct({
  projectId: Schema.String,
  projectName: Schema.String,
  number: NonNegativeInt,
  url: Schema.String,
  title: Schema.String,
  /** OPEN, CLOSED. */
  issueState: Schema.String,
  /** The author's login ("" when gh gives none). */
  author: Schema.String,
  assignees: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  /** ISO time of the last update. */
  updatedAt: Schema.String,
  /** ISO time it was opened. */
  createdAt: Schema.String,
  /** P8b: how many comments it has (absent from a server or gh that does not say). */
  comments: Schema.optionalKey(NonNegativeInt),
  /** P8b: the board card made from it ("On the board"); absent when none. */
  cardId: Schema.optionalKey(Schema.String),
});
export type ScmIssueListItem = typeof ScmIssueListItem.Type;

export const ScmIssueList = Schema.Struct({
  items: Schema.Array(ScmIssueListItem),
  /** Projects whose issues could not be read (no `gh`, signed out, not on GitHub), with why. */
  unavailable: Schema.Array(ScmUnavailable),
});
export type ScmIssueList = typeof ScmIssueList.Type;

/**
 * UI v3 Worktrees: one git worktree of a project's repository (`git worktree list`), and the
 * card or chat it belongs to when Aftermath made it.
 */
export const ScmWorktree = Schema.Struct({
  path: Schema.String,
  /** The checked-out branch (null: detached, or a bare repository). */
  branch: Schema.NullOr(Schema.String),
  /** Its HEAD commit ("" for none). */
  head: Schema.String,
  detached: Schema.Boolean,
  /** The repository's main worktree (the first git lists). */
  isMain: Schema.Boolean,
  locked: Schema.Boolean,
  /** git would prune it: its folder is gone. */
  prunable: Schema.Boolean,
  /** Uncommitted changes (tracked or untracked); only when asked for (`dirty: true`), and absent when unreadable. */
  dirty: Schema.optionalKey(Schema.Boolean),
  /** With `dirty`: how many files have uncommitted changes. */
  changed: Schema.optionalKey(NonNegativeInt),
  /** Aftermath's worktree of a card or a worktree chat (null: not one of Aftermath's). */
  origin: Schema.NullOr(Schema.Literals(WORKTREE_ORIGINS)),
  cardId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  /** P8b, with `dirty: true`: when it was last used (epoch ms; its HEAD commit, index or HEAD file, the newest). */
  lastUsedAt: Schema.optionalKey(Schema.Number),
  /**
   * P8b, with `dirty: true`: "Prune idle" would remove it: not the main checkout, not locked, no card
   * or chat of Aftermath's, clean, and unused for `SCM_WORKTREE_IDLE_DAYS`.
   */
  idle: Schema.optionalKey(Schema.Boolean),
});
export type ScmWorktree = typeof ScmWorktree.Type;

/** P8b: a worktree unused this long (and otherwise idle) is one "Prune idle" removes. */
export const SCM_WORKTREE_IDLE_DAYS = 7;
/** P8b: a worktree's disk size is read again after this long (ms). */
export const SCM_WORKTREE_SIZE_TTL_MS = 10 * 60_000;

export const ScmWorktreeSize = Schema.Struct({
  path: Schema.String,
  /** Bytes on disk; null when it could not be read (gone, too slow). */
  bytes: Schema.NullOr(Schema.Number),
});
export type ScmWorktreeSize = typeof ScmWorktreeSize.Type;

export const ScmWorktreePruneResult = Schema.Struct({
  removed: Schema.Array(Schema.String),
  /** Asked for but kept, with why ("has uncommitted changes", "no longer idle"…). */
  kept: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
});
export type ScmWorktreePruneResult = typeof ScmWorktreePruneResult.Type;

export const ScmLaneSegment = Schema.Struct({ from: NonNegativeInt, to: NonNegativeInt, color: NonNegativeInt });
export type ScmLaneSegment = typeof ScmLaneSegment.Type;
export const ScmLogRow = Schema.Struct({
  sha: Schema.String,
  parents: Schema.Array(Schema.String),
  author: Schema.String,
  /** Epoch ms. */
  at: Schema.Number,
  /** `%D`: "HEAD -> main, origin/main, tag: v1". */
  refs: Schema.String,
  subject: Schema.String,
  lane: NonNegativeInt,
  color: NonNegativeInt,
  top: Schema.Array(ScmLaneSegment),
  bottom: Schema.Array(ScmLaneSegment),
  width: NonNegativeInt,
  /** UI v3 History: a commit of HEAD that no remote-tracking branch holds yet (absent: pushed, or no remote). */
  unpushed: Schema.optionalKey(Schema.Boolean),
});
export type ScmLogRow = typeof ScmLogRow.Type;

export const ScmCommitDetail = Schema.Struct({
  sha: Schema.String,
  parents: Schema.Array(Schema.String),
  author: Schema.String,
  email: Schema.String,
  at: Schema.Number,
  message: Schema.String,
  files: Schema.Array(DiffFile),
  /** More files than the cap: the rest are not listed. */
  truncated: Schema.Boolean,
});
export type ScmCommitDetail = typeof ScmCommitDetail.Type;

export const ScmConflictState = Schema.Struct({
  operation: Schema.NullOr(ScmOperation),
  /** The commit being brought in (MERGE_HEAD and friends), when one is. */
  otherSha: Schema.NullOr(Schema.String),
  /** "Merge branch 'feature'", from MERGE_MSG's first line; else the short sha. */
  otherLabel: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  /** `conflicts`: how many the file still has (0: all edited out). */
  files: Schema.Array(Schema.Struct({ path: Schema.String, x: Schema.String, y: Schema.String, conflicts: Schema.optionalKey(NonNegativeInt) })),
  /** Files that had conflicts and have none any more. */
  done: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The other side's branch ("feature/login"; in a rebase, the branch the commits go on top of). */
  theirs: Schema.optionalKey(Schema.String),
});
export type ScmConflictState = typeof ScmConflictState.Type;

export const ScmConflictSides = Schema.Struct({
  path: Schema.String,
  /** null: the side has no such file (added on one side, deleted on the other). */
  base: Schema.NullOr(Schema.String),
  ours: Schema.NullOr(Schema.String),
  theirs: Schema.NullOr(Schema.String),
  /** The file on disk with its conflict markers; null when absent. */
  working: Schema.NullOr(Schema.String),
  binary: Schema.Boolean,
  tooLarge: Schema.Boolean,
});
export type ScmConflictSides = typeof ScmConflictSides.Type;

export const ScmResolution = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ours") }),
  Schema.Struct({ kind: Schema.Literal("theirs") }),
  Schema.Struct({ kind: Schema.Literal("content"), content: Schema.String }),
]);
export type ScmResolution = typeof ScmResolution.Type;

/** How a step that can stop at conflicts ended. */
export const ScmFlowResult = Schema.Struct({ outcome: Schema.Literals(["done", "conflicts"]), message: Schema.String });
export type ScmFlowResult = typeof ScmFlowResult.Type;

const Paths = Schema.Array(Schema.String).check(Schema.isMaxLength(SCM_MAX_PATHS));
const Errors = Schema.Union([ScmRefused, NotFound, DbError]);
const Base = { projectId: Schema.String, target: ScmTarget };

export const ScmRpcs = RpcGroup.make(
  Rpc.make("ScmGetStatus", { payload: Base, success: ScmStatus, error: Errors }),
  Rpc.make("ScmTargets", { payload: { projectId: Schema.String }, success: Schema.Array(ScmCardTarget), error: Errors }),
  Rpc.make("ScmFileDiff", {
    payload: { ...Base, path: Schema.String, side: Schema.Literals(["staged", "unstaged"]) },
    success: ScmFileDiffResult,
    error: Errors,
  }),
  Rpc.make("ScmStage", { payload: { ...Base, paths: Paths }, error: Errors }),
  Rpc.make("ScmUnstage", { payload: { ...Base, paths: Paths }, error: Errors }),
  /** Snapshot first (undoable), then back to the index; untracked files go to the Trash. */
  Rpc.make("ScmDiscard", { payload: { ...Base, paths: Paths }, error: Errors }),
  /** `amend`: into the last commit instead (an empty message keeps that commit's own). */
  Rpc.make("ScmCommit", {
    payload: { ...Base, message: Schema.String, amend: Schema.optionalKey(Schema.Boolean) },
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
  /**
   * "Pull and push": fetch, put the branch's own commits on top of the remote's, then (with `push`)
   * push. Stops at conflicts without pushing; never forced.
   */
  Rpc.make("ScmPullRebase", { payload: { ...Base, push: Schema.Boolean }, success: ScmFlowResult, error: Errors }),
  /** "Finish merge": commits it (a rebase goes on, and may stop at the next conflict). Never pushes. */
  Rpc.make("ScmFinishMerge", { payload: Base, success: ScmFlowResult, error: Errors }),
  /** "Cancel merge": back to before it started. */
  Rpc.make("ScmCancelMerge", { payload: Base, success: Schema.Struct({ message: Schema.String }), error: Errors }),
  /** S4: stage / unstage / discard the selected lines of one file, if its diff still has `patchHash`. */
  Rpc.make("ScmApplySelection", {
    payload: {
      ...Base,
      path: Schema.String,
      side: Schema.Literals(["staged", "unstaged"]),
      patchHash: Schema.String,
      action: Schema.Literals(["stage", "unstage", "discard"]),
      selection: ScmLineSelection,
    },
    error: Errors,
  }),
  /** S6: a commit message drafted from the staged diff by a fast model with no tools. Never commits. */
  Rpc.make("ScmDraftMessage", { payload: Base, success: Schema.Struct({ message: Schema.String }), error: Errors }),
  /**
   * UI v2 Pull requests: the owner's pull requests in every project, newest first. UI v3: one
   * project's (`projectId`), and everyone's (`author: "anyone"`).
   */
  Rpc.make("ScmPrList", {
    payload: { state: ScmPrListState, projectId: Schema.optionalKey(Schema.String), author: Schema.optionalKey(ScmPrAuthor) },
    success: ScmPrList,
    error: Errors,
  }),
  /** One pull request with its conversation, checks, reviews, commits and merge methods. */
  Rpc.make("ScmPrView", { payload: { projectId: Schema.String, number: NonNegativeInt }, success: ScmPrDetail, error: Errors }),
  /** Its changed files as diffs. */
  Rpc.make("ScmPrFiles", {
    payload: { projectId: Schema.String, number: NonNegativeInt },
    success: Schema.Struct({ files: Schema.Array(DiffFile), truncated: Schema.Boolean }),
    error: Errors,
  }),
  /** Merges it on GitHub, only while its head is still `headSha`; `deleteBranch` also deletes the branch there. */
  Rpc.make("ScmPrMerge", {
    payload: { projectId: Schema.String, number: NonNegativeInt, headSha: Schema.String, method: ScmMergeMethod, deleteBranch: Schema.Boolean },
    success: Schema.Struct({ message: Schema.String }),
    error: Errors,
  }),
  /** The failed steps' log of a GitHub Actions job. */
  Rpc.make("ScmPrCheckLog", {
    payload: { projectId: Schema.String, runId: Schema.String, jobId: Schema.optionalKey(Schema.String) },
    success: Schema.Struct({ log: Schema.String, truncated: Schema.Boolean }),
    error: Errors,
  }),
  /** "Run again": the failed jobs of these GitHub Actions runs. */
  Rpc.make("ScmPrRerun", {
    payload: { projectId: Schema.String, runIds: Schema.Array(Schema.String).check(Schema.isMaxLength(20)) },
    success: Schema.Struct({ message: Schema.String }),
    error: Errors,
  }),
  /** What a new pull request would hold; reads only. */
  Rpc.make("ScmPrStart", {
    payload: { projectId: Schema.String, head: Schema.optionalKey(Schema.String), base: Schema.optionalKey(Schema.String) },
    success: ScmPrStart,
    error: Errors,
  }),
  /** "Write it for me": a title and text drafted from the branch's commits and diff by a fast model with no tools. */
  Rpc.make("ScmPrDraftText", {
    payload: { projectId: Schema.String, head: Schema.String, base: Schema.String },
    success: Schema.Struct({ title: Schema.String, body: Schema.String }),
    error: Errors,
  }),
  /** "Push and open": pushes the branch (never forced), then opens the pull request. */
  Rpc.make("ScmPrCreate", {
    payload: {
      projectId: Schema.String,
      head: Schema.String,
      base: Schema.String,
      title: Schema.String.check(Schema.isMaxLength(SCM_PR_TITLE_MAX)),
      body: Schema.String.check(Schema.isMaxLength(SCM_PR_BODY_MAX)),
      reviewers: Schema.Array(Schema.String).check(Schema.isMaxLength(50)),
      draft: Schema.Boolean,
    },
    success: Schema.Struct({ number: NonNegativeInt, url: Schema.String }),
    error: Errors,
  }),
  /** UI v3 Issues: every project's (or `projectId`'s) issues in `state`, everyone's (or the owner's: `filter`), newest first. */
  Rpc.make("ScmIssueList", {
    payload: { state: ScmIssueListState, projectId: Schema.optionalKey(Schema.String), filter: Schema.optionalKey(ScmIssueFilter) },
    success: ScmIssueList,
    error: Errors,
  }),
  /** UI v3 Worktrees: every git worktree of the project's repository; `dirty` also reads each one's status. */
  Rpc.make("ScmWorktreeList", {
    payload: { projectId: Schema.String, dirty: Schema.optionalKey(Schema.Boolean) },
    success: Schema.Array(ScmWorktree),
    error: Errors,
  }),
  /** P8b Branches: local and remote branches with ahead/behind (upstream and base) and their tip commit. */
  Rpc.make("ScmBranchDetails", { payload: { projectId: Schema.String }, success: ScmBranchDetails, error: Errors }),
  /** P8b Worktrees: each worktree's disk size, read lazily and cached (`refresh` reads again). */
  Rpc.make("ScmWorktreeSizes", {
    payload: { projectId: Schema.String, refresh: Schema.optionalKey(Schema.Boolean) },
    success: Schema.Array(ScmWorktreeSize),
    error: Errors,
  }),
  /**
   * P8b "Prune idle": removes the given worktrees, each only if it is still idle (re-checked under
   * the git lock: listed in this repository, clean, no card or chat, unused for the idle days). Never forced.
   */
  Rpc.make("ScmWorktreePrune", {
    payload: { projectId: Schema.String, paths: Schema.Array(Schema.String).check(Schema.isMaxLength(500)) },
    success: ScmWorktreePruneResult,
    error: Errors,
  }),
  /** P8b "New worktree": a worktree of an existing local branch, in the app's worktrees folder. */
  Rpc.make("ScmWorktreeAdd", {
    payload: { projectId: Schema.String, branch: Schema.String },
    success: Schema.Struct({ path: Schema.String }),
    error: Errors,
  }),
  /** P8b "Add to board": a Backlog card from the issue (or the one already made from it). */
  Rpc.make("ScmIssueAddToBoard", {
    payload: { projectId: Schema.String, number: NonNegativeInt },
    success: Schema.Struct({ cardId: Schema.String, created: Schema.Boolean }),
    error: Errors,
  }),
  /** P8b History: `git revert` of one commit on the target's branch (clean tree, not a merge). Undoable. */
  Rpc.make("ScmRevert", { payload: { ...Base, sha: Schema.String }, success: Schema.Struct({ sha: Schema.String }), error: Errors }),
  /** S7: a page of history (topo order) with its graph lanes. */
  Rpc.make("ScmLog", {
    /** `ref`: one branch's commits (UI v3 History's branch filter); absent: every branch. */
    payload: { ...Base, skip: NonNegativeInt, limit: NonNegativeInt, ref: Schema.optionalKey(Schema.String) },
    /** `remotes`: the repository's remote names, so a ref chip can tell `origin/x` from a local `team/x`. */
    success: Schema.Struct({ commits: Schema.Array(ScmLogRow), hasMore: Schema.Boolean, remotes: Schema.optionalKey(Schema.Array(Schema.String)) }),
    error: Errors,
  }),
  Rpc.make("ScmCommitDetail", { payload: { ...Base, sha: Schema.String }, success: ScmCommitDetail, error: Errors }),
  /** S8: the unmerged files and what is being merged. */
  Rpc.make("ScmConflicts", { payload: Base, success: ScmConflictState, error: Errors }),
  Rpc.make("ScmConflictFile", { payload: { ...Base, path: Schema.String }, success: ScmConflictSides, error: Errors }),
  /** Snapshot (undoable), then ours / theirs / the given content, then `git add`. */
  Rpc.make("ScmResolve", { payload: { ...Base, path: Schema.String, resolution: ScmResolution }, error: Errors }),
);
