import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectGitStatus } from "@aftermath/contracts";
import { Duration, Effect, Option, Semaphore } from "effect";
import { afterAll, beforeAll, beforeEach, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { sandboxSkip } from "../test-support/sandbox-skip.js";
import { resetFetchRecords } from "./remote.js";
import { createWorktree, repoFacts } from "./worktree.js";
import {
  fastForward,
  type GitSyncDeps,
  makeGitSync,
  NO_MOVE_LOG,
  parseSyncSetting,
  type RefMove,
  type RefMoveLog,
  readHeads,
  SYNC_MIN_GAP_MS,
  syncDecision,
  undoLastMove,
} from "./sync.js";

/** C2 §3, §6: the sync decision, the fast-forward under the lock, and the loop's rules. */

let dir = "";
let bare = "";
let seed = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

const commit = (cwd: string, name: string) => {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", name);
  return out(cwd, "rev-parse", "HEAD");
};

/** A fresh clone of the bare remote (on `main`, tracking `origin/main`), then the remote one commit ahead. */
const behindProject = () => {
  n += 1;
  const path = join(dir, `p${n}`);
  git(dir, "clone", "-q", bare, path);
  const next = commit(seed, `s${n}.txt`);
  git(seed, "push", "-q", "origin", "main");
  return { path, before: out(path, "rev-parse", "HEAD"), next };
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-sync-")));
  bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  seed = join(dir, "seed");
  git(dir, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-b", "main");
  commit(seed, "a.txt");
  git(seed, "push", "-q", "origin", "main");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => resetFetchRecords());

// ---------------------------------------------------------------------------------------------
// syncDecision.
// ---------------------------------------------------------------------------------------------

const branch = (over: Partial<Extract<ProjectGitStatus, { state: "branch" }>> = {}): ProjectGitStatus => ({
  state: "branch",
  branch: "main",
  upstream: "origin/main",
  upstreamGone: false,
  remote: "origin",
  ahead: 0,
  behind: 3,
  diverged: false,
  dirty: 0,
  lastFetchAt: null,
  fetchError: null,
  ...over,
});

test("AFT-615: a sync skipped for an untrusted .git names the check that failed", () => {
  expect(syncDecision({ state: "unsafe-repo" })).toEqual({ kind: "skip", reason: "the project's .git is not in a shape the app trusts" });
  expect(syncDecision({ state: "unsafe-repo", detail: "core.hooksPath = x in /p/.git/config runs git hooks" })).toEqual({
    kind: "skip",
    reason: "the project's .git is not in a shape the app trusts. core.hooksPath = x in /p/.git/config runs git hooks",
  });
});

test("syncDecision: fast-forward only when clean, on its upstream, nothing ahead and something behind", () => {
  expect(syncDecision(branch())).toEqual({ kind: "ff" });
  expect(syncDecision(branch({ dirty: 2 }))).toEqual({ kind: "skip", reason: "3 behind — local changes" });
  expect(syncDecision(branch({ ahead: 2, behind: 5, diverged: true }))).toEqual({
    kind: "skip",
    reason: "diverged: 2 ahead, 5 behind",
  });
  expect(syncDecision(branch({ upstream: null, remote: null, behind: 0 }))).toEqual({
    kind: "skip",
    reason: "not on its upstream branch",
  });
  expect(syncDecision(branch({ upstream: null, upstreamGone: true, behind: 0 }))).toEqual({
    kind: "skip",
    reason: "its upstream branch is gone",
  });
  expect(syncDecision(branch({ behind: 0 }))).toEqual({ kind: "skip", reason: "up to date" });
  expect(syncDecision(branch({ behind: 0, ahead: 4 }))).toEqual({ kind: "skip", reason: "up to date" });
  expect(syncDecision({ state: "detached", sha: "a".repeat(40), dirty: 0 })).toEqual({
    kind: "skip",
    reason: "not on its upstream branch",
  });
  expect(syncDecision({ state: "unborn", branch: "main", dirty: 0 })).toEqual({ kind: "skip", reason: "no commits" });
  expect(syncDecision({ state: "no-git" }).kind).toBe("skip");
  expect(syncDecision({ state: "unsafe-repo" }).kind).toBe("skip");
});

test("the setting is on unless it says false", () => {
  expect(parseSyncSetting(Option.none())).toBe(true);
  expect(parseSyncSetting(Option.some("true"))).toBe(true);
  expect(parseSyncSetting(Option.some("false"))).toBe(false);
  expect(parseSyncSetting(Option.some("junk"))).toBe(true);
});

// ---------------------------------------------------------------------------------------------
// The loop against temp repos.
// ---------------------------------------------------------------------------------------------

/** An in-memory ref-move log over `rows` (newest last); `onRecord` runs before each write. */
const memoryLog = (rows: RefMove[], onRecord: () => void = () => {}): RefMoveLog => {
  const ids: number[] = [];
  let next = 1;
  return {
    record: (m) =>
      Effect.sync(() => {
        onRecord();
        rows.push(m);
        ids.push(next);
        return next++;
      }),
    discard: (id) =>
      Effect.sync(() => {
        const i = ids.indexOf(id);
        if (i >= 0) {
          ids.splice(i, 1);
          rows.splice(i, 1);
        }
      }),
    last: () =>
      Effect.sync(() => {
        const m = rows.at(-1);
        return m === undefined ? null : { ...m, id: ids.at(-1) ?? 0, at: 0 };
      }),
    lastOnRef: (_projectId, ref) =>
      Effect.sync(() => {
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const m = rows[i];
          if (m !== undefined && m.ref === ref) return { ...m, id: ids[i] ?? 0, at: 0 };
        }
        return null;
      }),
  };
};

type Harness = {
  readonly deps: GitSyncDeps;
  readonly moves: RefMove[];
  readonly locks: { held: number; taken: number };
  enabled: boolean;
  clock: number;
};

const harness = (paths: Record<string, string>): Harness => {
  const h: Harness = {
    moves: [],
    locks: { held: 0, taken: 0 },
    enabled: true,
    clock: 1_000_000,
    deps: undefined as unknown as GitSyncDeps,
  };
  (h as { deps: GitSyncDeps }).deps = {
    projects: Effect.sync(() => Object.entries(paths).map(([id, path]) => ({ id, path }))),
    rootOf: (id) => Effect.succeed(paths[id] ?? null),
    syncEnabled: () => Effect.sync(() => h.enabled),
    withGit: (_id, effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          h.locks.held += 1;
          h.locks.taken += 1;
        }),
        () => effect,
        () => Effect.sync(() => void (h.locks.held -= 1)),
      ),
    moves: memoryLog(h.moves, () => {
      // Written before the move, under the lock.
      expect(h.locks.held).toBe(1);
    }),
    testAllowFileProtocol: true,
    now: () => h.clock,
  };
  return h;
};

const withSync = <A>(h: Harness, f: (s: ReturnType<typeof makeGitSync>) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        return yield* f(makeGitSync(h.deps, scope));
      }),
    ),
  );

test("clean and behind: fetched, fast-forwarded under the lock to the upstream sha, the move logged first", async () => {
  const p = behindProject();
  const h = harness({ p: p.path });
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result).toEqual({ kind: "synced", fetch: "ok", oldSha: p.before, newSha: p.next });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.next);
  expect(out(p.path, "status", "--porcelain")).toBe("");
  expect(h.locks).toEqual({ held: 0, taken: 1 });
  expect(h.moves).toEqual([{ projectId: "p", ref: "refs/heads/main", oldSha: p.before, newSha: p.next, reason: "sync" }]);
  // The owner's reflog is kept.
  expect(out(p.path, "reflog", "-1", "--format=%H")).toBe(p.next);
});

test("dirty: fetched, never moved; the reason says local changes", async () => {
  const p = behindProject();
  writeFileSync(join(p.path, "a.txt"), "edited\n");
  const h = harness({ p: p.path });
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result).toEqual({ kind: "skipped", fetch: "ok", reason: "1 behind — local changes" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
  expect(h.locks.taken).toBe(0);
  expect(h.moves).toEqual([]);
});

test("diverged: never moved", async () => {
  const p = behindProject();
  const local = commit(p.path, `local${n}.txt`);
  const h = harness({ p: p.path });
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result).toEqual({ kind: "skipped", fetch: "ok", reason: "diverged: 1 ahead, 1 behind" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(local);
});

test("a feature branch with local edits (no upstream): never touched", async () => {
  const p = behindProject();
  git(p.path, "checkout", "-q", "-b", "feature");
  writeFileSync(join(p.path, "wip.txt"), "wip\n");
  const head = out(p.path, "rev-parse", "HEAD");
  const h = harness({ p: p.path });
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result).toEqual({ kind: "skipped", fetch: "no-upstream", reason: "not on its upstream branch" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(head);
  expect(out(p.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
});

test("the setting off: fetched, not moved", async () => {
  const p = behindProject();
  const h = harness({ p: p.path });
  h.enabled = false;
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result).toEqual({ kind: "skipped", fetch: "ok", reason: "sync is off" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
});

test("under the lock, HEAD is re-read: a commit made after the decision moves nothing", async () => {
  const p = behindProject();
  git(p.path, "fetch", "-q");
  const heads = await Effect.runPromise(readHeads(p.path));
  expect(heads).toEqual({ ref: "refs/heads/main", head: p.before, upstream: p.next });
  const owner = commit(p.path, `owner${n}.txt`);
  const moves: RefMove[] = [];
  const outcome = await Effect.runPromise(
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: p.next }, memoryLog(moves)),
  );
  expect(outcome).toEqual({ kind: "skip", reason: "HEAD moved" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(owner);
  expect(moves).toEqual([]);
});

test("under the lock, a branch switched after the decision moves nothing", async () => {
  const p = behindProject();
  git(p.path, "fetch", "-q");
  git(p.path, "checkout", "-q", "-b", "other");
  const outcome = await Effect.runPromise(
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: p.next }, NO_MOVE_LOG),
  );
  expect(outcome).toEqual({ kind: "skip", reason: "not on its upstream branch" });
  expect(out(p.path, "rev-parse", "main")).toBe(p.before);
});

test("the exact upstream sha read after the fetch is merged, not a newer @{u}", async () => {
  const p = behindProject();
  git(p.path, "fetch", "-q");
  const first = p.next;
  const second = commit(seed, `t${n}.txt`);
  git(seed, "push", "-q", "origin", "main");
  git(p.path, "fetch", "-q");
  expect(out(p.path, "rev-parse", "@{u}")).toBe(second);
  const outcome = await Effect.runPromise(
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: first }, NO_MOVE_LOG),
  );
  expect(outcome).toEqual({ kind: "moved", oldSha: p.before, newSha: first });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(first);
});

test("a failed fetch never fast-forwards to the local remote-tracking ref (a card turn can write it)", async () => {
  const p = behindProject();
  // The remote-tracking ref points past main, as a sandboxed card turn could set it.
  git(p.path, "fetch", "-q");
  const h = harness({ p: p.path });
  // The remote is unreachable: the sync must not take refs/remotes/origin/main on trust.
  git(p.path, "remote", "set-url", "origin", "ssh://example.invalid/none.git");
  const script = join(dir, `ssh-deny-${n}.sh`);
  writeFileSync(script, "#!/bin/sh\necho 'Permission denied (publickey).' >&2\nexit 255\n");
  chmodSync(script, 0o755);
  git(p.path, "config", "core.sshCommand", script);
  const result = await withSync(h, (s) =>
    Effect.gen(function* () {
      const first = yield* s.syncProject("p", "interval");
      return { first, paused: s.fetchPaused("p") };
    }),
  );
  expect(result.first).toEqual({ kind: "skipped", fetch: "auth", reason: "the fetch did not succeed" });
  expect(result.paused).toBe(true);
  expect(out(p.path, "rev-parse", "main")).toBe(p.before);
  expect(h.moves).toEqual([]);
});

test("after an auth failure, background fetches stop until Fetch now", async () => {
  n += 1;
  const path = join(dir, `p${n}`);
  git(dir, "clone", "-q", bare, path);
  git(path, "remote", "set-url", "origin", "ssh://example.invalid/none.git");
  const script = join(dir, `ssh-deny-${n}.sh`);
  writeFileSync(script, "#!/bin/sh\necho 'Permission denied (publickey).' >&2\nexit 255\n");
  chmodSync(script, 0o755);
  git(path, "config", "core.sshCommand", script);
  const h = harness({ p: path });
  const r = await withSync(h, (s) =>
    Effect.gen(function* () {
      const first = yield* s.syncProject("p", "interval");
      const second = yield* s.syncProject("p", "interval");
      // The owner fixed their key: "Fetch now" clears the pause and fetches.
      git(path, "remote", "set-url", "origin", bare);
      git(path, "config", "--unset", "core.sshCommand");
      const manual = yield* s.fetchNow("p");
      return { first, second, manual, paused: s.fetchPaused("p") };
    }),
  );
  expect(r.first.fetch).toBe("auth");
  expect(r.second.fetch).toBe("paused");
  expect(r.manual.fetch).toBe("ok");
  expect(r.paused).toBe(false);
});

test("focus and dispatch triggers fetch a project at most once a minute", async () => {
  const p = behindProject();
  const h = harness({ p: p.path });
  let fetches = 0;
  const counting: GitSyncDeps = {
    ...h.deps,
    rootOf: (id) => Effect.sync(() => {
      fetches += 1;
      return id === "p" ? p.path : null;
    }),
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = makeGitSync(counting, yield* Effect.scope);
        yield* s.beforeDispatchStart("p");
        yield* s.beforeDispatchStart("p");
        h.clock += SYNC_MIN_GAP_MS - 1;
        yield* s.beforeDispatchStart("p");
        h.clock += 1;
        yield* s.beforeDispatchStart("p");
      }),
    ),
  );
  expect(fetches).toBe(2);
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.next);
});

test("a project that is not a git checkout is skipped without failing", async () => {
  const h = harness({ p: join(dir, "nowhere") });
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result.kind).toBe("skipped");
});

// ---------------------------------------------------------------------------------------------
// Undo (C2 §4).
// ---------------------------------------------------------------------------------------------

/** A project synced once through the loop: its log holds that sync. */
const syncedProject = async () => {
  const p = behindProject();
  const h = harness({ p: p.path });
  const result = await withSync(h, (s) => s.syncProject("p", "interval"));
  expect(result.kind).toBe("synced");
  const log = memoryLog(h.moves);
  return { p, h, log };
};

test("undo restores the old sha, keeps the reflog, and logs itself as a move", async () => {
  const { p, h, log } = await syncedProject();
  const outcome = await Effect.runPromise(undoLastMove("p", p.path, log));
  expect(outcome).toEqual({ kind: "undone", ref: "refs/heads/main", fromSha: p.next, toSha: p.before });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
  expect(out(p.path, "status", "--porcelain")).toBe("");
  expect(out(p.path, "reflog", "-1", "--format=%H")).toBe(p.before);
  expect(h.moves.at(-1)).toEqual({ projectId: "p", ref: "refs/heads/main", oldSha: p.next, newSha: p.before, reason: "undo" });
  // An undo is not undone again.
  expect(await Effect.runPromise(undoLastMove("p", p.path, log))).toEqual({ kind: "refused", reason: "nothing to undo" });
});

test("after an undo, a card's update from main (another ref, now the newest move) does not end the hold", async () => {
  const { p, h, log } = await syncedProject();
  await Effect.runPromise(undoLastMove("p", p.path, log));
  // A card's branch updated from main: the project's newest move, on `aftermath/card`.
  h.moves.push({ projectId: "p", ref: "refs/heads/aftermath/card", oldSha: p.before, newSha: p.next, reason: "card-sync:c1" });
  for (const trigger of ["interval", "manual"] as const) {
    const again = await withSync(h, (s) => s.syncProject("p", trigger));
    expect(again).toMatchObject({ kind: "skipped", reason: "last sync was undone" });
  }
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
  // A sync, an undo and two more syncs with fetches against a local remote: slow on a loaded
  // machine (it timed out at the default 5s in the merge check, 2026-12-08).
}, 30_000);

test("after an undo the loop leaves that upstream commit alone, then syncs once the upstream moves on", async () => {
  const { p, h, log } = await syncedProject();
  await Effect.runPromise(undoLastMove("p", p.path, log));
  const again = await withSync(h, (s) => s.syncProject("p", "manual"));
  expect(again).toEqual({ kind: "skipped", fetch: "ok", reason: "last sync was undone" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
  const newer = commit(seed, `u${n}.txt`);
  git(seed, "push", "-q", "origin", "main");
  const later = await withSync(h, (s) => s.syncProject("p", "manual"));
  expect(later).toEqual({ kind: "synced", fetch: "ok", oldSha: p.before, newSha: newer });
  // Three syncs with fetches against a local remote: slow on a loaded machine (the merge check).
}, 30_000);

test("undo is refused when the owner committed on top: nothing lost", async () => {
  const { p, h, log } = await syncedProject();
  const owner = commit(p.path, `owner-top${n}.txt`);
  const before = h.moves.length;
  const outcome = await Effect.runPromise(undoLastMove("p", p.path, log));
  expect(outcome).toEqual({ kind: "refused", reason: "main moved on since the sync" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(owner);
  expect(h.moves.length).toBe(before);
});

test("undo is refused with local changes (tracked or untracked): no file lost", async () => {
  const { p, log } = await syncedProject();
  writeFileSync(join(p.path, "a.txt"), "edited\n");
  writeFileSync(join(p.path, "new.txt"), "new\n");
  const outcome = await Effect.runPromise(undoLastMove("p", p.path, log));
  expect(outcome).toEqual({ kind: "refused", reason: "2 changed — local changes" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.next);
  expect(out(p.path, "show", ":a.txt")).toBe("a.txt");
  expect(execFileSync("cat", [join(p.path, "a.txt")]).toString()).toBe("edited\n");
  expect(execFileSync("cat", [join(p.path, "new.txt")]).toString()).toBe("new\n");
});

test("undo is refused on another branch, and with nothing logged", async () => {
  const { p, log } = await syncedProject();
  git(p.path, "checkout", "-q", "-b", "elsewhere");
  expect(await Effect.runPromise(undoLastMove("p", p.path, log))).toEqual({ kind: "refused", reason: "not on main" });
  expect(out(p.path, "rev-parse", "main")).toBe(p.next);
  expect(await Effect.runPromise(undoLastMove("p", p.path, memoryLog([])))).toEqual({
    kind: "refused",
    reason: "nothing to undo",
  });
});

test("C3: a merge (or a reason this build does not know) as the last move is not undone as a sync", async () => {
  const { p, h, log } = await syncedProject();
  const head = out(p.path, "rev-parse", "HEAD");
  const before = h.moves.length;
  for (const reason of ["merge:card-1", "other"] as const) {
    const merged = { ...log, last: () => Effect.succeed({ id: 9, at: 1, projectId: "p", ref: "refs/heads/main", oldSha: p.before, newSha: head, reason }) };
    expect(await Effect.runPromise(undoLastMove("p", p.path, merged))).toEqual({ kind: "refused", reason: "nothing to undo" });
  }
  expect(out(p.path, "rev-parse", "HEAD")).toBe(head);
  expect(h.moves.length).toBe(before);
});

test("a fast-forward git refuses is dropped from the log (not offered for undo)", async () => {
  const p = behindProject();
  git(p.path, "fetch", "-q");
  // A lock the owner's own git holds: the merge cannot take the index.
  writeFileSync(join(p.path, ".git", "index.lock"), "");
  const moves: RefMove[] = [];
  const outcome = await Effect.runPromise(
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: p.next }, memoryLog(moves)),
  );
  rmSync(join(p.path, ".git", "index.lock"));
  expect(outcome).toEqual({ kind: "busy" });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
  expect(moves).toEqual([]);
});

test("a ref lock the owner's git holds: busy, and the tree is not half-moved (nothing checked out)", async () => {
  for (const lock of [join(".git", "refs", "heads", "main.lock"), join(".git", "HEAD.lock")]) {
    const p = behindProject();
    git(p.path, "fetch", "-q");
    writeFileSync(join(p.path, lock), "");
    const moves: RefMove[] = [];
    const outcome = await Effect.runPromise(
      fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: p.next }, memoryLog(moves)),
    );
    rmSync(join(p.path, lock));
    expect(outcome).toEqual({ kind: "busy" });
    expect(out(p.path, "rev-parse", "HEAD")).toBe(p.before);
    // `git merge` would have checked the new tree out before failing on the ref: nothing staged.
    expect(out(p.path, "status", "--porcelain")).toBe("");
    expect(moves).toEqual([]);
  }
});

// Six rounds of a whole sync racing a worktree create (~150 git execs): 56 s of its 60 s at load
// ~460 even run alone, past it in the merge check's full parallel run (2026-12-09). Skips there,
// with the marker; Review and Test still run it.
const RACE = "a sync racing a card's worktree create: the card branches from the old or the new HEAD, never a half-moved tree";
sandboxSkip(test, RACE, "six whole syncs racing worktree creates, past 60 s on the loaded merge-check Mac")(RACE, async () => {
  for (let i = 0; i < 6; i += 1) {
    const p = behindProject();
    const h = harness({ p: p.path });
    const lock = Semaphore.makeUnsafe(1);
    const inner = h.deps.withGit;
    (h as { deps: GitSyncDeps }).deps = { ...h.deps, withGit: (id, effect) => Semaphore.withPermit(lock, inner(id, effect)) };
    // As `createUnderLock`: under the project's git lock, read HEAD, check the tree, add the worktree there.
    const create = Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(i * 15));
      return yield* h.deps.withGit(
        "p",
        Effect.gen(function* () {
          const facts = yield* repoFacts(p.path);
          const dirty = out(p.path, "status", "--porcelain", "--untracked-files=no");
          const made = yield* createWorktree(p.path, `race-${n}-${i}`, facts.headSha ?? "");
          return { base: facts.headSha, dirty, made };
        }),
      );
    });
    const [synced, card] = await withSync(h, (s) =>
      Effect.all([s.syncProject("p", "interval"), create], { concurrency: "unbounded" }).pipe(Effect.orDie),
    );
    expect(synced).toMatchObject({ kind: "synced", newSha: p.next });
    expect([p.before, p.next]).toContain(card.base);
    expect(card.dirty).toBe("");
    expect(out(card.made.path, "rev-parse", "HEAD")).toBe(card.base);
    expect(out(card.made.path, "status", "--porcelain")).toBe("");
    expect(out(p.path, "rev-parse", "HEAD")).toBe(p.next);
    expect(out(p.path, "status", "--porcelain", "--untracked-files=no")).toBe("");
  }
}, 60_000);
