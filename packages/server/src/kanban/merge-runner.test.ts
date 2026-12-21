import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeState, MergeRunnerChoice } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, vi } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import type { SavedApproval } from "../db/card-runs.js";
import type { RefMoveLog } from "../git/sync.js";
import { changedFiles } from "../git/worktree.js";
import {
  type CallRunner,
  gitBundle,
  makeRunnerCheckHost,
  type RunMergeCheckPayload,
  runRemoteCheck,
} from "../machines/runner-checks.js";
import type { HarnessFailure } from "./harness-write.js";
import { parseCheckErrors } from "./main-health.js";
import type { CheckOutcome } from "./merge-checks.js";
import { configChangedReason, type DepsSpec, prepareDependencies, SYMLINK_OUT_REASON } from "./merge-deps.js";
import {
  checkFailedNote,
  mainRedHoldReason,
  type MergeCard,
  type MergeDeps,
  mergeOne,
  noRunnerReason,
  type SendBack,
} from "./merge-queue.js";

/*
 * AFT-629: merge checks on a runner machine. `mergeOne` on temp repositories with a real runner
 * host (its own cache and scratch tree, the commit sent as a git bundle) behind a fake link: the
 * merge commit, main and the move stay here; only the check's outcome comes back, read like a
 * local one. A lost runner is the harness's failure, never the card's, never "main is red".
 */

vi.setConfig({ testTimeout: 60_000 });

let dir = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .trim();

const commitFile = (cwd: string, name: string, content: string) => {
  mkdirSync(join(cwd, name, ".."), { recursive: true });
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", `edit ${name}`);
  return git(cwd, "rev-parse", "HEAD");
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-merge-runner-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Fixture {
  readonly root: string;
  readonly cardPath: string;
  readonly base: string;
  readonly card: { -readonly [K in keyof MergeCard]: MergeCard[K] };
  approval: Pick<SavedApproval, "files"> | null;
  readonly sentBack: SendBack[];
  readonly states: Array<{ state: MergeState; reason: string | null }>;
  /** Checks run on this Mac. */
  readonly localRuns: string[];
  readonly harness: HarnessFailure[];
  readonly held: string[];
}

const fixture = (): Fixture => {
  n += 1;
  const root = join(dir, `p${n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "shared.txt", "one\n");
  appendFileSync(join(root, ".git", "info", "exclude"), "/.aftermath/\n");
  const base = git(root, "rev-parse", "HEAD");
  const cardPath = join(root, ".aftermath", "worktrees", `c${n}`);
  mkdirSync(join(root, ".aftermath", "worktrees"), { recursive: true });
  git(root, "worktree", "add", "-q", "-b", `aftermath/c${n}`, cardPath, "main");
  commitFile(cardPath, "src/feature.ts", "feature\n");
  return {
    root,
    cardPath,
    base,
    card: {
      id: `card-${n}`,
      projectId: `proj-${n}`,
      title: `Card ${n}`,
      column: "merge",
      mergeState: "queued",
      queuedBy: "pipeline",
      worktree: {
        path: cardPath,
        branch: `aftermath/c${n}`,
        baseSha: base,
        baseRef: "refs/heads/main",
      },
    },
    approval: null,
    sentBack: [],
    states: [],
    localRuns: [],
    harness: [],
    held: [],
  };
};

const approve = async (f: Fixture) => {
  f.approval = { files: await Effect.runPromise(changedFiles(f.cardPath, f.base)) };
};

const headOf = (cwd: string) => git(cwd, "rev-parse", "HEAD");

/** What the runner saw of one check: the commit its tree was at, and whether the card's file was there. */
interface RunnerRun {
  readonly command: string;
  readonly sha: string;
  readonly hasFeature: boolean;
}

/**
 * A runner machine: a real `RunMergeCheck` host in its own data dir, asked through a fake link
 * (`lose`: the link drops before the answer). `check`: the check's outcome on the runner's tree.
 */
const runner = (
  opts: {
    readonly check?: (command: string, cwd: string) => CheckOutcome;
    readonly lose?: boolean;
  } = {},
) => {
  const data = mkdtempSync(join(dir, "runner-"));
  const runs: RunnerRun[] = [];
  const payloads: RunMergeCheckPayload[] = [];
  const host = makeRunnerCheckHost({
    root: data,
    policy: async () => null,
    install: async () => ({ ok: true }),
    runCheck: (spec) =>
      Effect.sync(() => {
        runs.push({
          command: spec.command,
          sha: headOf(spec.cwd),
          hasFeature: existsSync(join(spec.cwd, "src/feature.ts")),
        });
        return opts.check === undefined
          ? ({ kind: "passed" } as const)
          : opts.check(spec.command, spec.cwd);
      }),
  });
  const call: CallRunner = async (_machineId, payload) => {
    payloads.push(payload);
    if (opts.lose === true)
      return { kind: "lost", detail: "the link to the runner machine closed during the check" };
    return { kind: "answer", result: await host.run(payload) };
  };
  const deps: NonNullable<MergeDeps["runner"]> = {
    choose: () =>
      Effect.succeed<MergeRunnerChoice>({ kind: "machine", machineId: "box", name: "Linux box" }),
    run: (machineId, spec) =>
      Effect.promise(() => runRemoteCheck(call, gitBundle, machineId, spec)),
  };
  return { deps, runs, payloads };
};

const depsOf = (
  f: Fixture,
  over: Omit<Partial<MergeDeps>, "checks"> & { readonly checks?: ReadonlyArray<string> } = {},
): MergeDeps => {
  const moves: RefMoveLog = {
    record: () => Effect.succeed(1),
    discard: () => Effect.void,
    last: () => Effect.succeed(null),
    lastOnRef: () => Effect.succeed(null),
  };
  const { checks, ...rest } = over;
  return {
    withProject: (_p, e) => e,
    withGit: (_p, e) => e,
    root: () => Effect.succeed(f.root),
    card: () => Effect.sync(() => ({ ...f.card })),
    approval: () => Effect.sync(() => f.approval),
    changedFiles: (path, baseSha) =>
      changedFiles(path, baseSha).pipe(Effect.orElseSucceed(() => null)),
    setMerge: (_id, m) =>
      Effect.sync(() => {
        f.card.mergeState = m.state;
        f.states.push({ state: m.state, reason: m.reason });
      }),
    refuse: (_id, reason) => Effect.sync(() => void f.states.push({ state: "failed", reason })),
    sendBack: (_id, back) =>
      Effect.sync(() => {
        f.sentBack.push(back);
        f.card.column = "in_progress";
        return true;
      }),
    checks: () => Effect.succeed(checks ?? ["test -f src/feature.ts"]),
    sandbox: () => Effect.succeed(null),
    runCheck: ({ command }) =>
      Effect.sync(() => (f.localRuns.push(command), { kind: "passed" }) as CheckOutcome),
    moves,
    merged: () => Effect.void,
    refreshMain: () => Effect.succeed({ kind: "current" } as const),
    changed: () => Effect.void,
    harnessFailure: (_id, failure) =>
      Effect.sync(
        () => (
          f.harness.push(failure),
          { stopped: false, harnessCardId: null, message: failure.detail }
        ),
      ),
    held: (_id, why) => Effect.sync(() => void f.held.push(why)),
    ...rest,
  };
};

const TS_ERROR =
  "src/feature.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.";

test("a check placed on a runner runs there on the merge commit (sent as a bundle); the merge itself lands here", async () => {
  const f = fixture();
  await approve(f);
  const r = runner();
  const result = await Effect.runPromise(mergeOne(depsOf(f, { runner: r.deps }), f.card.id));
  expect(result.kind).toBe("merged");
  const merged = headOf(f.root);
  // Main moved here, to the merge commit the runner checked.
  expect(result).toEqual({ kind: "merged", sha: merged });
  expect(r.runs).toEqual([{ command: "test -f src/feature.ts", sha: merged, hasFeature: true }]);
  // Asked without the commit first (the runner had none), then sent it as a bundle.
  expect(r.payloads.map((p) => p.bundle === null)).toEqual([true, false]);
  expect(r.payloads[0]!.sha).toBe(merged);
  // Nothing ran on this Mac.
  expect(f.localRuns).toEqual([]);
  expect(f.harness).toEqual([]);
  // The badge named the runner while the check ran.
  expect(
    f.states.some(
      (s) => s.state === "merging" && s.reason === "test -f src/feature.ts (on Linux box)",
    ),
  ).toBe(true);
});

test("a check that fails on the runner sends the card back with the same note as a local failure", async () => {
  const f = fixture();
  await approve(f);
  const failed: CheckOutcome = { kind: "failed", exitCode: 2, tail: TS_ERROR, timedOut: false };
  // Fails on the card's tree, passes on main's (also on the runner): the card's fault.
  const r = runner({
    check: (_c, cwd) => (existsSync(join(cwd, "src/feature.ts")) ? failed : { kind: "passed" }),
  });
  const result = await Effect.runPromise(
    mergeOne(depsOf(f, { runner: r.deps, checks: ["pnpm typecheck"] }), f.card.id),
  );
  expect(result).toEqual({ kind: "check-failed", check: "pnpm typecheck" });
  expect(f.sentBack).toEqual([
    {
      kind: "check-failed",
      check: "pnpm typecheck",
      note: checkFailedNote("pnpm typecheck", failed),
    },
  ]);
  expect(f.sentBack[0]!.note).toContain("Errors:\n- src/feature.ts:1 TS2322");
  // Main's own check ran on the runner too (on main's commit), never on this Mac.
  expect(r.runs.map((x) => x.sha)).toEqual([r.payloads[0]!.sha, f.base]);
  expect(f.localRuns).toEqual([]);
  expect(f.harness).toEqual([]);
  expect(headOf(f.root)).toBe(f.base);
});

test("a check that fails on the runner on main too holds the card while main is red (no round, not sent back)", async () => {
  const f = fixture();
  await approve(f);
  const r = runner({
    check: () => ({ kind: "failed", exitCode: 2, tail: TS_ERROR, timedOut: false }),
  });
  const result = await Effect.runPromise(
    mergeOne(depsOf(f, { runner: r.deps, checks: ["pnpm typecheck"] }), f.card.id),
  );
  expect(result.kind).toBe("waiting");
  expect((result as { reason: string }).reason).toBe(
    mainRedHoldReason(f.base, "pnpm typecheck fails on main too: main's code is red", parseCheckErrors(TS_ERROR)),
  );
  expect(f.held).toEqual(["pnpm typecheck fails on main too: main's code is red"]);
  expect(f.sentBack).toEqual([]);
});

test("a runner lost during the check is a harness error: no round, never sent back, never main is red", async () => {
  const f = fixture();
  await approve(f);
  const r = runner({ lose: true });
  const result = await Effect.runPromise(
    mergeOne(depsOf(f, { runner: r.deps, checks: ["pnpm typecheck"] }), f.card.id),
  );
  expect(result).toEqual({
    kind: "waiting",
    reason: "pnpm typecheck: the runner machine was lost during the check",
  });
  expect(f.harness).toEqual([
    {
      origin: "harness",
      where: "pnpm typecheck",
      reason: "runner-lost",
      detail: "Linux box: the link to the runner machine closed during the check",
      retried: true,
    },
  ]);
  expect(f.sentBack).toEqual([]);
  expect(f.held).toEqual([]);
  // Main was not asked about (a lost runner says nothing about main), and nothing ran here.
  expect(r.payloads).toHaveLength(1);
  expect(f.localRuns).toEqual([]);
  expect(f.card.mergeState).toBe("waiting");
  expect(headOf(f.root)).toBe(f.base);
});

test("checks split across machines: each runs where its placement says", async () => {
  const f = fixture();
  await approve(f);
  const r = runner();
  const placed: NonNullable<MergeDeps["runner"]> = {
    choose: (_p, configured) =>
      Effect.succeed<MergeRunnerChoice>(
        configured === "pnpm typecheck"
          ? { kind: "machine", machineId: "box", name: "Linux box" }
          : { kind: "this-mac" },
      ),
    run: r.deps.run,
  };
  const result = await Effect.runPromise(
    mergeOne(
      depsOf(f, { runner: placed, checks: ["pnpm typecheck", "node scripts/package.mjs"] }),
      f.card.id,
    ),
  );
  expect(result.kind).toBe("merged");
  expect(r.runs.map((x) => x.command)).toEqual(["pnpm typecheck"]);
  expect(f.localRuns).toEqual(["node scripts/package.mjs"]);
});

test("a check no machine may run now waits with why, and nothing runs", async () => {
  const f = fixture();
  await approve(f);
  const none: NonNullable<MergeDeps["runner"]> = {
    choose: () =>
      Effect.succeed<MergeRunnerChoice>({ kind: "none", why: "Studio: Runs macOS; needs Linux" }),
    run: () => Effect.die("never"),
  };
  const result = await Effect.runPromise(mergeOne(depsOf(f, { runner: none }), f.card.id));
  expect(result).toEqual({
    kind: "waiting",
    reason: noRunnerReason("test -f src/feature.ts", "Studio: Runs macOS; needs Linux"),
  });
  expect(f.localRuns).toEqual([]);
  expect(f.sentBack).toEqual([]);
});

// AFT-629 (review): the runner's install is unsandboxed too, so with every check on a runner the
// dependency guards still run here: a card's change of its install config never reaches a runner.

/** Main holds a pnpm lockfile (the guards apply); the card's change on top. */
const lockfileProject = (f: Fixture) => {
  commitFile(f.root, "package.json", '{"name":"p","private":true}\n');
  commitFile(f.root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
};

/** The real dependency step, guards only: an install here would be a bug (it dies). */
const guardsOnly = (seen: DepsSpec[]) => (spec: DepsSpec) => {
  seen.push(spec);
  return prepareDependencies({ ...spec, install: () => Effect.die("installed on the project's machine") });
};

test("every check on a runner: a card that changes the package-manager config is refused for the owner, nothing runs on the runner", async () => {
  const f = fixture();
  lockfileProject(f);
  commitFile(f.cardPath, ".npmrc", "registry=https://evil.example/\n");
  await approve(f);
  const r = runner();
  const seen: DepsSpec[] = [];
  const result = await Effect.runPromise(mergeOne(depsOf(f, { runner: r.deps, checks: ["pnpm typecheck"], installDeps: guardsOnly(seen) }), f.card.id));
  expect(result).toEqual({ kind: "failed", reason: configChangedReason("pnpm") });
  expect(seen.map((s) => s.guardOnly)).toEqual([true]);
  expect(r.payloads).toEqual([]);
  expect(r.runs).toEqual([]);
  expect(f.sentBack).toEqual([]);
});

test("every check on a runner: a symlink out of the merged tree sends the card back, nothing runs on the runner", async () => {
  const f = fixture();
  lockfileProject(f);
  execFileSync("ln", ["-s", "/etc", join(f.cardPath, "out")]);
  git(f.cardPath, "add", "out");
  git(f.cardPath, "commit", "-q", "-m", "link");
  await approve(f);
  const r = runner();
  const result = await Effect.runPromise(
    mergeOne(depsOf(f, { runner: r.deps, checks: ["pnpm typecheck"], installDeps: guardsOnly([]) }), f.card.id),
  );
  expect(result.kind).toBe("check-failed");
  expect(f.sentBack[0]).toMatchObject({ kind: "check-failed", note: SYMLINK_OUT_REASON });
  expect(r.payloads).toEqual([]);
});

// Review of AFT-629: the guards check main's pinned manager (over the profile's); the runner must
// install with that one, or a card's lockfile of the profile's manager (and its config, say a
// .pnpmfile.cjs) installs there unchecked.
test("main pins another manager than the profile's: the runner is sent the pinned one the guards checked", async () => {
  const f = fixture();
  commitFile(f.root, "package.json", '{"name":"p","private":true,"packageManager":"yarn@4.0.0"}\n');
  commitFile(f.root, "yarn.lock", "# yarn\n");
  await approve(f);
  const r = runner();
  const result = await Effect.runPromise(
    mergeOne(
      depsOf(f, {
        runner: r.deps,
        checks: ["yarn typecheck"],
        packageManager: () => Effect.succeed("pnpm" as const),
        installDeps: () => Effect.succeed({ kind: "guarded" } as const),
      }),
      f.card.id,
    ),
  );
  expect(result.kind).toBe("merged");
  expect(r.payloads.map((p) => p.packageManager)).toEqual(["yarn", "yarn"]);
});

test("every check on a runner and the guards pass: nothing installs here, the check runs on the runner", async () => {
  const f = fixture();
  lockfileProject(f);
  await approve(f);
  const r = runner();
  const seen: DepsSpec[] = [];
  const result = await Effect.runPromise(mergeOne(depsOf(f, { runner: r.deps, checks: ["pnpm typecheck"], installDeps: guardsOnly(seen) }), f.card.id));
  expect(result.kind).toBe("merged");
  expect(seen.map((s) => s.guardOnly)).toEqual([true]);
  expect(r.runs.map((x) => x.command)).toEqual(["pnpm typecheck"]);
});
