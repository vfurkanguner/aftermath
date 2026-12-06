import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectGitStatus } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, beforeEach, expect, test } from "vite-plus/test";
import { resetFetchRecords } from "./remote.js";
import {
  fastForward,
  type GitSyncDeps,
  makeGitSync,
  parseSyncSetting,
  type RefMove,
  readHeads,
  SYNC_MIN_GAP_MS,
  syncDecision,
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
    recordMove: (m) =>
      Effect.sync(() => {
        // Written before the move, under the lock.
        expect(h.locks.held).toBe(1);
        h.moves.push(m);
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
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: p.next }, (m) =>
      Effect.sync(() => void moves.push(m)),
    ),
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
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: p.next }, () => Effect.void),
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
    fastForward("p", p.path, { branch: "main", headSha: p.before, upstreamSha: first }, () => Effect.void),
  );
  expect(outcome).toEqual({ kind: "moved", oldSha: p.before, newSha: first });
  expect(out(p.path, "rev-parse", "HEAD")).toBe(first);
});

test("an owner's own fetch is fast-forwarded with no network (paused project)", async () => {
  const p = behindProject();
  git(p.path, "fetch", "-q");
  const h = harness({ p: p.path });
  // A dispatcher-triggered sync with no remote reachable still fast-forwards to what is fetched.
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
  expect(result.first).toEqual({ kind: "synced", fetch: "auth", oldSha: p.before, newSha: p.next });
  expect(result.paused).toBe(true);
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
