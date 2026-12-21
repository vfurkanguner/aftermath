import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ProjectGitStatus } from "@aftermath/contracts";
import { Cause, Duration, Effect, Fiber, Option, type Scope } from "effect";
import type { GitRefMove, GitRefMoveRow } from "../db/git-ref-moves.js";
import { gitBaseEnv } from "./env.js";
import { withGitDetail } from "./project-git-dir.js";
import { fetchUpstream, type RemoteErrorReason, type RemoteRunError, runRemoteGit } from "./remote.js";
import { projectGitStatus } from "./status.js";
import { projectReadContext } from "./worktree.js";

/*
 * C2 §3, §6: keep a clean checkout on its upstream branch fast-forwarded.
 *
 * - `syncDecision` (pure): fast-forward only when on a branch with an upstream, nothing changed,
 *   nothing ahead and something behind; otherwise the reason, in the status line's words.
 * - `fastForward`: the move itself. The caller holds the engine's `withGit` lock (the one a card's
 *   worktree create takes for its `baseSha`), so a card start sees the old or the new HEAD, never
 *   a half-moved tree. Under that lock it re-reads HEAD (branch and sha) and the status, then
 *   `git merge --ff-only <the exact upstream sha read after the fetch>`. No network: the runner's
 *   `local` mode, every transport off. The owner's reflog and filters/attributes are kept (the
 *   plain base env: git-lfs smudges as the owner's own git would); hooks stay off. A lock the
 *   owner's git holds (index, HEAD, the ref) reads as busy before git runs, and the move has no
 *   kill timer: either would otherwise leave new files on the old HEAD (`moveRef`, `lockHeld`).
 * - `makeGitSync`: the per-project loop. Fetch (network, never under a lock) every 5 min, on app
 *   focus, and before a dispatcher start (at most once a minute per project); then decide and
 *   fast-forward. After an auth failure or a timeout, background fetches of that project stop until
 *   the owner presses "Fetch now" (`fetchNow`). A sync fast-forwards only to an upstream its own
 *   fetch just brought in: while fetches are paused or failing, nothing moves, not even after the
 *   owner's own `git fetch` (a sandboxed card turn can write the remote-tracking ref). Setting `git.sync.<projectId>` (default on) turns the fast-forward off, not the
 *   fetch. Logs carry reason tags only.
 * - `undoLastMove` (C2 §4): the owner's "Undo last sync", under the same lock: `git reset --keep`
 *   back to the sync's old sha, only if the ref still points where the sync left it and nothing is
 *   changed. Every move (sync and undo) is written to the ref-move log before it happens. After an
 *   undo the loop leaves that upstream commit alone until the upstream moves on.
 */

export const SYNC_INTERVAL_MS = 5 * 60_000;
/** Focus and dispatcher triggers fetch a project at most this often. */
export const SYNC_MIN_GAP_MS = 60_000;
/** A dispatcher start waits this long for its project's sync; past it the sync goes on alone. */
export const DISPATCH_WAIT_MS = 15_000;
/** `git.sync.<projectId>` (via `projectKey`): "false" turns the fast-forward off. */
export const GIT_SYNC_KEY_PREFIX = "git.sync";
export const GIT_SYNC_DEFAULT = true;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LOCK_CONTENTION = /Unable to create '[^']*\.lock': File exists/i;
const EXIT_NONE = 1;
/** Fetch failures after which background fetches of the project stop until "Fetch now". */
const PAUSING: ReadonlySet<RemoteErrorReason> = new Set(["auth", "timeout"]);

export type SyncDecision = { readonly kind: "ff" } | { readonly kind: "skip"; readonly reason: string };

/** The stored setting: only "false" turns it off; unset or anything else is the default (on). */
export const parseSyncSetting = (raw: Option.Option<string>): boolean =>
  Option.isNone(raw) ? GIT_SYNC_DEFAULT : raw.value.trim() === "false" ? false : GIT_SYNC_DEFAULT;

/** C2 §3: fast-forward, or why not (the spec's copy). */
export const syncDecision = (s: ProjectGitStatus): SyncDecision => {
  switch (s.state) {
    case "no-git":
      return { kind: "skip", reason: "not a git checkout" };
    case "unsafe-repo":
      return { kind: "skip", reason: withGitDetail("the project's .git is not in a shape the app trusts", s.detail) };
    case "unborn":
      return { kind: "skip", reason: "no commits" };
    case "detached":
      return { kind: "skip", reason: "not on its upstream branch" };
    case "branch": {
      if (s.upstream === null) {
        return { kind: "skip", reason: s.upstreamGone ? "its upstream branch is gone" : "not on its upstream branch" };
      }
      if (s.ahead > 0 && s.behind > 0) {
        return { kind: "skip", reason: `diverged: ${s.ahead} ahead, ${s.behind} behind` };
      }
      if (s.behind === 0) return { kind: "skip", reason: "up to date" };
      if (s.dirty > 0) return { kind: "skip", reason: `${s.behind} behind — local changes` };
      return { kind: "ff" };
    }
  }
};

// ---------------------------------------------------------------------------------------------
// The move.
// ---------------------------------------------------------------------------------------------

/** One ref the harness moves, written before the move (C2 §4: `git_ref_moves`). */
export type RefMove = GitRefMove;

/**
 * The ref-move log (`db/git-ref-moves.ts`): `record` writes a move before it happens (its id);
 * `discard` drops it when git then refused (nothing moved); `last` is the project's newest move.
 * A failed `record` moves nothing.
 */
export interface RefMoveLog<E = never> {
  readonly record: (move: RefMove) => Effect.Effect<number, E>;
  readonly discard: (id: number) => Effect.Effect<void, E>;
  readonly last: (projectId: string) => Effect.Effect<GitRefMoveRow | null, E>;
  /**
   * The project's newest move of one ref. The undo holds read this (never `last`): a move of
   * another ref, such as a card's update from main, must not end the hold of an undo.
   */
  readonly lastOnRef: (projectId: string, ref: string) => Effect.Effect<GitRefMoveRow | null, E>;
}

/** No log (tests of the move alone): nothing recorded, nothing to undo. */
export const NO_MOVE_LOG: RefMoveLog = {
  record: () => Effect.succeed(0),
  discard: () => Effect.void,
  last: () => Effect.succeed(null),
  lastOnRef: () => Effect.succeed(null),
};

/** What the checkout looked like when the fast-forward was decided (outside the lock). */
export type FfExpected = {
  readonly branch: string;
  readonly headSha: string;
  /** The upstream's sha read after the fetch: exactly this is merged. */
  readonly upstreamSha: string;
};

export type FfOutcome =
  | { readonly kind: "moved"; readonly oldSha: string; readonly newSha: string }
  /** Something changed since the decision (or the merge refused): nothing moved. */
  | { readonly kind: "skip"; readonly reason: string }
  /** The owner's own git holds a lock: retried next cycle. */
  | { readonly kind: "busy" };

const changedSince = (reason: string): FfOutcome => ({ kind: "skip", reason });

/** HEAD's symbolic ref and sha ("" when none), the upstream's sha ("" when none). Local reads only. */
export const readHeads = (realRoot: string) =>
  Effect.gen(function* () {
    const env = gitBaseEnv();
    const read = (args: readonly string[]) =>
      runRemoteGit(realRoot, args, env, { mode: "local", readOnly: true }).pipe(
        Effect.map((s) => s.trim()),
        Effect.catchIf(
          (e: RemoteRunError) => e.failure === "exit" && e.exitCode === EXIT_NONE,
          () => Effect.succeed(""),
        ),
      );
    const ref = yield* read(["symbolic-ref", "-q", "HEAD"]);
    const head = yield* read(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    // `--verify -q` exits 1 when `@{u}` does not resolve; a missing upstream config is fatal (128).
    const upstream = yield* read(["rev-parse", "--verify", "-q", "@{upstream}^{commit}"]).pipe(
      Effect.catchIf(
        (e: RemoteRunError) => e.failure === "exit",
        () => Effect.succeed(""),
      ),
    );
    return { ref, head, upstream };
  });

/**
 * C2 §6: the fast-forward. MUST run under the engine's `withGit(projectId)` lock. Re-reads HEAD and
 * the status under it; moves nothing unless the checkout is still exactly as decided. `record` is
 * called before the move (the ref-move log); a failed record moves nothing.
 */
export const fastForward = <E>(
  projectId: string,
  root: string,
  expected: FfExpected,
  moves: RefMoveLog<E>,
): Effect.Effect<FfOutcome, E> =>
  Effect.gen(function* () {
    const context = yield* projectReadContext(root).pipe(Effect.option);
    if (Option.isNone(context)) return changedSince("not a git checkout");
    const { realRoot } = context.value;
    const heads = yield* readHeads(realRoot).pipe(Effect.option);
    if (Option.isNone(heads)) return changedSince("git did not answer");
    if (heads.value.ref !== `refs/heads/${expected.branch}`) return changedSince("not on its upstream branch");
    if (heads.value.head !== expected.headSha) return changedSince("HEAD moved");
    if (!FULL_SHA.test(expected.upstreamSha)) return changedSince("no upstream commit");
    const status = yield* projectGitStatus(root).pipe(Effect.option);
    if (Option.isNone(status)) return changedSince("git did not answer");
    const decision = syncDecision(status.value);
    if (decision.kind === "skip") return changedSince(decision.reason);
    const ref = `refs/heads/${expected.branch}`;
    const moved = yield* moveRef(realRoot, moves, {
      move: { projectId, ref, oldSha: expected.headSha, newSha: expected.upstreamSha, reason: "sync" },
      args: ["merge", "--ff-only", "--no-autostash", "--no-edit", "-q", expected.upstreamSha],
    });
    if (moved === "busy") return { kind: "busy" } as const;
    if (moved === "failed") return changedSince("fast-forward failed");
    return { kind: "moved", oldSha: expected.headSha, newSha: expected.upstreamSha } as const;
  });

export type MergeMoveOutcome = "moved" | "busy" | "refused";

/**
 * C3 §2 step 6: the merge queue's move, through the same runner as the sync (logged first, the
 * owner's reflog and filters kept, discarded when git refused). MUST run under `withGit`, after
 * the caller re-read HEAD on `ref` at `oldSha`. Only `git merge --ff-only <newSha>`: git itself
 * refuses when the owner's local edits overlap the incoming change (`refused`, nothing moved);
 * edits that do not overlap are kept.
 */
export const mergeFastForward = <E>(
  realRoot: string,
  moves: RefMoveLog<E>,
  move: RefMove,
): Effect.Effect<MergeMoveOutcome, E> =>
  !FULL_SHA.test(move.newSha)
    ? Effect.succeed("refused" as const)
    : moveRef(realRoot, moves, {
        move,
        args: ["merge", "--ff-only", "--no-autostash", "--no-edit", "-q", move.newSha],
      }).pipe(Effect.map((moved) => (moved === "failed" ? ("refused" as const) : moved)));

/**
 * Records the move, runs git (local mode, the owner's reflog and filters kept), checks the ref
 * landed on `newSha`. A refusal or lock contention drops the record (nothing moved). The record,
 * the move and the check are one uninterruptible step: a shutdown never leaves the checkout
 * half-moved or the log out of step.
 */
export const moveRef = <E>(
  realRoot: string,
  moves: RefMoveLog<E>,
  step: { readonly move: RefMove; readonly args: readonly string[] },
): Effect.Effect<"moved" | "busy" | "failed", E> =>
  Effect.gen(function* () {
    if (yield* lockHeld(realRoot, step.move.ref)) return "busy" as const;
    const id = yield* moves.record(step.move);
    // No kill timer (`timeoutMs: null`): `merge`/`reset` check the new tree out before they move the
    // ref, and a git-lfs smudge of a big file can take minutes. Killed half-way, the checkout
    // would hold the new files on the old HEAD (a "dirty" tree nobody made). Local mode: no
    // network, so git always ends; a hung filter is the owner's own git config, as in their shell.
    const ran = yield* runRemoteGit(realRoot, step.args, gitBaseEnv(), { mode: "local", timeoutMs: null }).pipe(
      Effect.as<"moved" | "busy" | "failed">("moved"),
      Effect.catch((e: RemoteRunError) =>
        Effect.succeed<"busy" | "failed">(e.failure === "exit" && LOCK_CONTENTION.test(e.stderr) ? "busy" : "failed"),
      ),
    );
    const after = yield* readHeads(realRoot).pipe(Effect.option);
    const landed = Option.isSome(after) && after.value.ref === step.move.ref && after.value.head === step.move.newSha;
    if (landed) return "moved" as const;
    // Git refused: nothing moved, so nothing to undo either.
    const unmoved = Option.isSome(after) && after.value.head === step.move.oldSha;
    if (unmoved) yield* moves.discard(id);
    return ran === "busy" ? ("busy" as const) : ("failed" as const);
  }).pipe(Effect.uninterruptible);

/**
 * Whether the owner's own git holds a lock the move needs: the index, HEAD, or the ref. Checked
 * before git runs because `git merge --ff-only` checks the new tree out first and only then fails
 * on a locked ref, leaving the new files on the old HEAD. (A lock taken in the instant between this
 * check and git's own is still refused by git; the window is that instant only.) An unreadable git
 * dir reads as busy: retried next cycle.
 */
const lockHeld = (realRoot: string, ref: string): Effect.Effect<boolean> =>
  runRemoteGit(realRoot, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], gitBaseEnv(), {
    mode: "local",
    readOnly: true,
  }).pipe(
    Effect.flatMap((out) => {
      const [gitDir, commonDir] = out.trim().split("\n");
      // Git < 2.31 ignores `--path-format=absolute` (relative paths would be checked against the
      // server's cwd and always read "free"): anything not absolute reads as busy.
      if (gitDir === undefined || commonDir === undefined || !isAbsolute(gitDir) || !isAbsolute(commonDir)) {
        return Effect.succeed(true);
      }
      const locks = [join(gitDir, "index.lock"), join(gitDir, "HEAD.lock"), join(commonDir, `${ref}.lock`)];
      return Effect.promise(() =>
        Promise.all(locks.map((l) => lstat(l).then(() => true, () => false))).then((held) => held.some(Boolean)),
      );
    }),
    Effect.catch(() => Effect.succeed(true)),
  );

// ---------------------------------------------------------------------------------------------
// Undo.
// ---------------------------------------------------------------------------------------------

export type UndoOutcome =
  | { readonly kind: "undone"; readonly ref: string; readonly fromSha: string; readonly toSha: string }
  | { readonly kind: "refused"; readonly reason: string };

const refused = (reason: string): UndoOutcome => ({ kind: "refused", reason });
const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");

/**
 * C2 §4, §6: undo the project's last sync. MUST run under the engine's `withGit(projectId)` lock.
 * Refused unless the last move is a sync, the checkout is still on its ref, the ref still points at
 * the move's `newSha` (nothing committed or moved since) and nothing is changed (untracked files
 * count). Then `git reset --keep <oldSha>` (git itself also refuses to lose a local change), logged
 * as an `undo` move first. Every check is re-read here, just before the reset.
 */
export const undoLastMove = <E>(
  projectId: string,
  root: string,
  moves: RefMoveLog<E>,
  /**
   * 2026-12-07: the undo of a card's update from main (`card-sync:<cardId>`, `card-sync.ts`), run
   * in that card's worktree; absent: such a move is not undone here.
   */
  cardSync?: (last: GitRefMoveRow) => Effect.Effect<UndoOutcome, E>,
): Effect.Effect<UndoOutcome, E> =>
  Effect.gen(function* () {
    const last = yield* moves.last(projectId);
    if (last !== null && last.reason.startsWith("card-sync:") && cardSync !== undefined) return yield* cardSync(last);
    // Only a sync is undone here: an undo, a merge (C3, `merge:<cardId>`: reverted by its own
    // action) or a reason this build does not know is never offered as "Undo last sync".
    if (last === null || last.reason !== "sync") return refused("nothing to undo");
    if (!FULL_SHA.test(last.oldSha) || !FULL_SHA.test(last.newSha)) return refused("nothing to undo");
    const context = yield* projectReadContext(root).pipe(Effect.option);
    if (Option.isNone(context)) return refused("not a git checkout");
    const { realRoot } = context.value;
    const heads = yield* readHeads(realRoot).pipe(Effect.option);
    if (Option.isNone(heads)) return refused("git did not answer");
    if (heads.value.ref !== last.ref) return refused(`not on ${branchOf(last.ref)}`);
    if (heads.value.head !== last.newSha) return refused(`${branchOf(last.ref)} moved on since the sync`);
    const status = yield* projectGitStatus(root).pipe(Effect.option);
    if (Option.isNone(status)) return refused("git did not answer");
    if (status.value.state !== "branch") return refused(`not on ${branchOf(last.ref)}`);
    if (status.value.dirty > 0) return refused(`${status.value.dirty} changed — local changes`);
    const moved = yield* moveRef(realRoot, moves, {
      move: { projectId, ref: last.ref, oldSha: last.newSha, newSha: last.oldSha, reason: "undo" },
      args: ["reset", "--keep", "-q", last.oldSha],
    });
    if (moved === "busy") return refused("git is busy; try again");
    if (moved === "failed") return refused("git refused the undo");
    return { kind: "undone", ref: last.ref, fromSha: last.newSha, toSha: last.oldSha } as const;
  });

/** After an undo, the sync leaves the undone upstream commit alone until the upstream moves on. */
export const undoneSync = (last: GitRefMoveRow | null, heads: { readonly head: string; readonly upstream: string }): boolean =>
  last !== null && last.reason === "undo" && last.newSha === heads.head && last.oldSha === heads.upstream;

// ---------------------------------------------------------------------------------------------
// The loop.
// ---------------------------------------------------------------------------------------------

/** `merge` (AFT-561): the merge queue, before each merge attempt. */
export type SyncTrigger = "interval" | "focus" | "dispatch" | "manual" | "merge";

/** AFT-561: how long a merge attempt waits for a sync of its project already in flight. */
export const MERGE_SYNC_WAIT_MS = 60_000;
const MERGE_SYNC_POLL_MS = 500;

/**
 * AFT-561: the merge queue's base sync before a merge attempt: one sync (`merge` trigger: fetch,
 * then fast-forward). Another sync of the project in flight (`busy`, nothing fetched) is waited
 * for (at most `MERGE_SYNC_WAIT_MS`) and the sync made again, so the attempt never runs on the
 * base as it was before that sync. The fast-forward obeys the owner's settings as every sync does:
 * with `git.sync` off, or the checkout dirty, diverged or off its upstream branch, the base is
 * fetched but not moved, and the attempt uses the local branch as it is (a branch merged upstream
 * is then recognised only once the owner brings the base up to date). Never fails.
 */
export const syncBeforeMerge = (
  syncProject: (projectId: string, trigger: SyncTrigger) => Effect.Effect<SyncResult>,
  projectId: string,
  waitMs: number = MERGE_SYNC_WAIT_MS,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const until = Date.now() + waitMs;
    for (;;) {
      const result = yield* syncProject(projectId, "merge");
      const inFlight = result.kind === "busy" && result.fetch === "skipped";
      if (!inFlight || Date.now() >= until) return;
      yield* Effect.sleep(Duration.millis(MERGE_SYNC_POLL_MS));
    }
  });

/** How the fetch went: `ok`; `skipped` (throttled, or paused after an auth failure); else its reason. */
export type FetchOutcome = "ok" | "skipped" | "paused" | RemoteErrorReason;

export type SyncResult =
  | { readonly kind: "synced"; readonly fetch: FetchOutcome; readonly oldSha: string; readonly newSha: string }
  | { readonly kind: "skipped"; readonly fetch: FetchOutcome; readonly reason: string }
  /** Another sync of the project is running, or the owner's git holds a lock. */
  | { readonly kind: "busy"; readonly fetch: FetchOutcome };

export interface GitSyncDeps {
  /** Every project (id and checkout path). */
  readonly projects: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly path: string }>>;
  /** The project's checkout, or null when it is gone. */
  readonly rootOf: (projectId: string) => Effect.Effect<string | null>;
  /** `git.sync.<projectId>` (default on). */
  readonly syncEnabled: (projectId: string) => Effect.Effect<boolean>;
  /** The engine's git lock (`KanbanEngine.withGit`). */
  readonly withGit: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** The ref-move log, written before each move (a database failure is a defect: no move); absent: none. */
  readonly moves?: RefMoveLog;
  /**
   * After each sync of the project (whatever it did: a fetch, a move, a failed fetch, or nothing):
   * its status line may have changed. Not for a sync turned away because another was running.
   */
  readonly onChange?: (projectId: string) => Effect.Effect<void>;
  /**
   * After each project's sync in a cycle (the interval or focus pass): C3's merge queue retries
   * its waiting cards here (local changes in the checkout, the checkout on another branch).
   */
  readonly afterSync?: (projectId: string) => Effect.Effect<void>;
  /** TEST ONLY: fetch a `file://` remote. */
  readonly testAllowFileProtocol?: boolean;
  /** E2E only: the loop's interval (default `SYNC_INTERVAL_MS`). */
  readonly intervalMs?: number;
  /** E2E only: the least gap between focus/dispatcher syncs of a project (default `SYNC_MIN_GAP_MS`). */
  readonly minGapMs?: number;
  readonly now?: () => number;
}

export interface GitSync {
  /** One sync of the project: fetch (unless throttled or paused), decide, fast-forward. Never fails. */
  readonly syncProject: (projectId: string, trigger: SyncTrigger) => Effect.Effect<SyncResult>;
  /** The owner's "Fetch now": clears the auth pause, fetches and syncs. */
  readonly fetchNow: (projectId: string) => Effect.Effect<SyncResult>;
  /** The app window became focused: every project, in the background. */
  readonly onFocus: Effect.Effect<void>;
  /**
   * The dispatcher is about to start a card of the project: sync it first (at most once a minute),
   * waiting at most `DISPATCH_WAIT_MS` (past it the sync goes on in the background).
   */
  readonly beforeDispatchStart: (projectId: string) => Effect.Effect<void>;
  /** Whether background fetches of the project stopped after an auth failure or a timeout. */
  readonly fetchPaused: (projectId: string) => boolean;
  /** Every `SYNC_INTERVAL_MS`, each project in turn (the first pass at once). Runs until interrupted. */
  readonly run: Effect.Effect<never>;
}

const log = (line: string, annotations: Record<string, string>) =>
  Effect.logInfo(line).pipe(Effect.annotateLogs(annotations));

export const makeGitSync = (deps: GitSyncDeps, scope: Scope.Scope): GitSync => {
  const now = deps.now ?? Date.now;
  const moves: RefMoveLog = deps.moves ?? NO_MOVE_LOG;
  const onChange = deps.onChange ?? (() => Effect.void);
  const paused = new Set<string>();
  const inflight = new Set<string>();
  /** Per project: when a focus/dispatch-triggered sync last started (epoch ms). */
  const lastAttempt = new Map<string, number>();

  const fetchStep = (projectId: string, root: string, trigger: SyncTrigger): Effect.Effect<FetchOutcome> =>
    Effect.suspend(() => {
      if (trigger === "manual") paused.delete(projectId);
      else if (paused.has(projectId)) return Effect.succeed<FetchOutcome>("paused");
      return fetchUpstream(root, { testAllowFileProtocol: deps.testAllowFileProtocol === true }).pipe(
        Effect.as<FetchOutcome>("ok"),
        Effect.catch((e) =>
          Effect.sync((): FetchOutcome => {
            if (PAUSING.has(e.reason)) paused.add(projectId);
            return e.reason;
          }),
        ),
      );
    });

  const syncOnce = (projectId: string, trigger: SyncTrigger): Effect.Effect<SyncResult> =>
    Effect.gen(function* () {
      const root = yield* deps.rootOf(projectId);
      if (root === null) return { kind: "skipped", fetch: "skipped", reason: "not a git checkout" } as const;
      const fetch = yield* fetchStep(projectId, root, trigger);
      const status = yield* projectGitStatus(root).pipe(
        Effect.catch(() => Effect.succeed<ProjectGitStatus>({ state: "no-git" })),
      );
      const decision = syncDecision(status);
      if (decision.kind === "skip") return { kind: "skipped", fetch, reason: decision.reason } as const;
      if (!(yield* deps.syncEnabled(projectId))) return { kind: "skipped", fetch, reason: "sync is off" } as const;
      if (status.state !== "branch") return { kind: "skipped", fetch, reason: "not on its upstream branch" } as const;
      // Only an upstream this same sync fetched: a sandboxed card turn can write
      // refs/remotes/<origin>/<main> (the common git dir is writable to it), and a fast-forward to
      // it would put the card's unreviewed commits on main as a recorded (trusted) "sync" move.
      if (fetch !== "ok") return { kind: "skipped", fetch, reason: "the fetch did not succeed" } as const;
      const context = yield* projectReadContext(root).pipe(Effect.option);
      if (Option.isNone(context)) return { kind: "skipped", fetch, reason: "not a git checkout" } as const;
      const heads = yield* readHeads(context.value.realRoot).pipe(Effect.option);
      if (Option.isNone(heads) || !FULL_SHA.test(heads.value.head) || !FULL_SHA.test(heads.value.upstream)) {
        return { kind: "skipped", fetch, reason: "git did not answer" } as const;
      }
      // The owner undid the last sync: leave that upstream commit alone until the upstream moves on.
      // The newest move of this branch: a card's update from main (another ref) never ends the hold.
      if (undoneSync(yield* moves.lastOnRef(projectId, `refs/heads/${status.branch}`), heads.value)) {
        return { kind: "skipped", fetch, reason: "last sync was undone" } as const;
      }
      const expected: FfExpected = { branch: status.branch, headSha: heads.value.head, upstreamSha: heads.value.upstream };
      const outcome = yield* deps.withGit(projectId, fastForward(projectId, root, expected, moves));
      if (outcome.kind === "busy") return { kind: "busy", fetch } as const;
      if (outcome.kind === "skip") return { kind: "skipped", fetch, reason: outcome.reason } as const;
      yield* log("git sync fast-forwarded", { trigger });
      return { kind: "synced", fetch, oldSha: outcome.oldSha, newSha: outcome.newSha } as const;
    });

  const syncProject: GitSync["syncProject"] = (projectId, trigger) =>
    Effect.suspend(() => {
      // One background sync per project at a time; the owner's "Fetch now" always runs (a second
      // fast-forward is harmless: it re-checks HEAD under the lock).
      if (trigger !== "manual" && inflight.has(projectId)) return Effect.succeed<SyncResult>({ kind: "busy", fetch: "skipped" });
      // Only the sync that set the flag clears it (a "Fetch now" beside a background one leaves it).
      const owns = !inflight.has(projectId);
      inflight.add(projectId);
      return syncOnce(projectId, trigger).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log("git sync failed", { trigger }).pipe(
                Effect.as<SyncResult>({ kind: "skipped", fetch: "skipped", reason: "sync failed" }),
              ),
        ),
        Effect.ensuring(Effect.sync(() => owns && inflight.delete(projectId))),
        Effect.tap(() => onChange(projectId)),
      );
    });

  /** Focus and dispatch: at most once per `SYNC_MIN_GAP_MS` per project. */
  const throttled = (projectId: string): boolean => {
    const t = now();
    const last = lastAttempt.get(projectId);
    if (last !== undefined && t - last < (deps.minGapMs ?? SYNC_MIN_GAP_MS)) return true;
    lastAttempt.set(projectId, t);
    return false;
  };

  const allProjects = (trigger: SyncTrigger) =>
    Effect.gen(function* () {
      const projects = yield* deps.projects;
      yield* Effect.forEach(
        projects,
        (p) =>
          Effect.gen(function* () {
            if (trigger !== "interval" && throttled(p.id)) return;
            yield* syncProject(p.id, trigger);
            if (deps.afterSync !== undefined) yield* deps.afterSync(p.id);
          }),
        { concurrency: 4, discard: true },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("git sync pass failed", { trigger }),
      ),
    );

  return {
    syncProject,
    fetchNow: (projectId) => syncProject(projectId, "manual"),
    onFocus: allProjects("focus").pipe(Effect.forkIn(scope), Effect.asVoid),
    beforeDispatchStart: (projectId) =>
      Effect.suspend(() => {
        if (throttled(projectId)) return Effect.void;
        return syncProject(projectId, "dispatch").pipe(
          Effect.forkIn(scope),
          Effect.flatMap((fiber) => Fiber.join(fiber).pipe(Effect.timeoutOption(Duration.millis(DISPATCH_WAIT_MS)))),
          Effect.asVoid,
        );
      }),
    fetchPaused: (projectId) => paused.has(projectId),
    run: Effect.forever(allProjects("interval").pipe(Effect.andThen(Effect.sleep(Duration.millis(deps.intervalMs ?? SYNC_INTERVAL_MS))))),
  };
};
