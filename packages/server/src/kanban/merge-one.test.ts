import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeState, SandboxPolicy, SandboxSkips } from "@aftermath/contracts";
import { Effect, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import type { SavedApproval } from "../db/card-runs.js";
import type { GitRefMoveRow } from "../db/git-ref-moves.js";
import type { RefMove, RefMoveLog } from "../git/sync.js";
import { mergeTargetIntoCard, mergeTree } from "../git/merge.js";
import { changedFiles, harnessGit } from "../git/worktree.js";
import { downloadAttemptLine } from "./harness-failures.js";
import type { HarnessFailure } from "./harness-write.js";
import type { CheckOutcome } from "./merge-checks.js";
import { CONFIG_CHANGED_REASON, DEPS_STEP_LABEL, prepareDependencies } from "./merge-deps.js";
import { refreshMainInstall } from "./worktree-modules.js";
import { parseServices } from "./worktree-env.js";
import { type CheckError, mainHealthOf, startNotice } from "./main-health.js";
import {
  AFFECTED_E2E_TESTS,
  AFFECTED_UNIT_TESTS,
  PACKAGING_EXTERNALS,
  PACKAGING_EXTERNALS_SCRIPT,
  CARD_MERGE_FAILED_REASON,
  checkFailedNote,
  checkMainHealth,
  conflictNote,
  heldAtSha,
  heldByNightly,
  mainRedHoldLine,
  mainRedHoldReason,
  transientMergeWait,
  LOCAL_CHANGES_REASON,
  type MergeCard,
  type MergeDeps,
  makeMergeQueue,
  mergeOne,
  NOT_AHEAD_REASON,
  NOT_APPROVED_REASON,
  reconcileAtBoot,
  resolveChecks,
  runnableChecks,
  RUN_LIVE_REASON,
  retriedMergeWait,
  type SendBack,
  WORKTREE_GONE_REASON,
} from "./merge-queue.js";

// AFT-596 (review): these drive real git. Run from the repo root (no server config) the default 5s
// timeout applied and a slow git failed tests at random; the server config's 30s, whatever runs them.
vi.setConfig({ testTimeout: 30_000 });

/** C3 §2, §2a, Safety details: `mergeOne` on temp repositories (the spec's Testing section, revert aside). */

let dir = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  })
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
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-merge-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Fixture {
  readonly root: string;
  readonly cardPath: string;
  readonly base: string;
  readonly card: { -readonly [K in keyof MergeCard]: MergeCard[K] } & { mergedSha: string | null };
  approval: Pick<SavedApproval, "files"> | null;
  readonly moves: Array<RefMove & { id: number }>;
  readonly sentBack: SendBack[];
  readonly mergedCalls: string[];
  readonly checkRuns: string[];
  readonly states: Array<{ state: MergeState; reason: string | null }>;
}

/** A project on `main` (one commit) and a card worktree on `aftermath/c<n>` with one commit, in Done and queued. */
const fixture = (cardFiles: Record<string, string> = { "src/feature.ts": "feature\n" }): Fixture => {
  n += 1;
  const root = join(dir, `p${n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "shared.txt", "one\ntwo\nthree\n");
  appendFileSync(join(root, ".git", "info", "exclude"), "/.aftermath/\n");
  const base = git(root, "rev-parse", "HEAD");
  const slug = `c${n}`;
  const cardPath = join(root, ".aftermath", "worktrees", slug);
  mkdirSync(join(root, ".aftermath", "worktrees"), { recursive: true });
  git(root, "worktree", "add", "-q", "-b", `aftermath/${slug}`, cardPath, "main");
  for (const [name, content] of Object.entries(cardFiles)) commitFile(cardPath, name, content);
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
      worktree: { path: cardPath, branch: `aftermath/${slug}`, baseSha: base, baseRef: "refs/heads/main" },
      mergedSha: null,
    },
    approval: null,
    moves: [],
    sentBack: [],
    mergedCalls: [],
    checkRuns: [],
    states: [],
  };
};

/** Approves the card's current changes (as the review would). */
const approve = async (f: Fixture) => {
  const files = await Effect.runPromise(changedFiles(f.cardPath, f.base));
  f.approval = { files };
};

const depsOf = (
  f: Fixture,
  over: Omit<Partial<MergeDeps>, "checks"> & {
    checks?: ReadonlyArray<string>;
    check?: (command: string, cwd: string) => CheckOutcome;
    /**
     * 2026-12-11 (board steward): a check run on main alone (the merge worktree at main's commit,
     * after a failure). Default: main passes. Recorded in `checkRuns` as `main: <command>`.
     */
    mainCheck?: (command: string) => CheckOutcome;
  } = {},
): MergeDeps => {
  let nextId = 1;
  const moves: RefMoveLog = {
    record: (move) =>
      Effect.sync(() => {
        const id = nextId++;
        f.moves.push({ ...move, id });
        return id;
      }),
    discard: (id) =>
      Effect.sync(() => {
        const i = f.moves.findIndex((m) => m.id === id);
        if (i !== -1) f.moves.splice(i, 1);
      }),
    last: () => Effect.succeed(null),
    lastOnRef: () => Effect.succeed(null),
  };
  const { checks, check, mainCheck, ...rest } = over;
  return {
    withProject: (_p, e) => e,
    withGit: (_p, e) => e,
    root: () => Effect.succeed(f.root),
    card: () => Effect.sync(() => ({ ...f.card })),
    approval: () => Effect.sync(() => f.approval),
    changedFiles: (path, baseSha) => changedFiles(path, baseSha).pipe(Effect.orElseSucceed(() => null)),
    setMerge: (_id, m) =>
      Effect.sync(() => {
        f.card.mergeState = m.state;
        if (m.mergedSha !== undefined) f.card.mergedSha = m.mergedSha;
        f.states.push({ state: m.state, reason: m.reason });
      }),
    refuse: (_id, reason) =>
      Effect.sync(() => {
        f.card.mergeState = "failed";
        f.states.push({ state: "failed", reason });
      }),
    sendBack: (_id, back) =>
      Effect.sync(() => {
        f.sentBack.push(back);
        f.card.column = "in_progress";
        f.card.mergeState = back.kind === "conflict" ? "conflict" : "failed";
        if (back.kind === "conflict" && f.card.worktree !== null) f.card.worktree = { ...f.card.worktree, baseSha: back.baseSha };
        return true;
      }),
    checks: () => Effect.succeed(checks ?? ["true"]),
    sandbox: () => Effect.succeed(null),
    runCheck: ({ command, cwd }) =>
      Effect.sync(() => {
        if (git(cwd, "rev-parse", "HEAD") === headOf(f.root)) {
          f.checkRuns.push(`main: ${command}`);
          return mainCheck === undefined ? ({ kind: "passed" } as const) : mainCheck(command);
        }
        f.checkRuns.push(command);
        return check === undefined ? ({ kind: "passed" } as const) : check(command, cwd);
      }),
    moves,
    merged: (id) => Effect.sync(() => void f.mergedCalls.push(id)),
    // 2026-12-10: no real `pnpm install` in a test checkout.
    refreshMain: () => Effect.succeed({ kind: "current" } as const),
    changed: () => Effect.void,
    ...rest,
  };
};

const run = (deps: MergeDeps, id: string) => Effect.runPromise(mergeOne(deps, id));
const headOf = (root: string) => git(root, "rev-parse", "HEAD");
const parents = (root: string, sha: string) => git(root, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1);

test("a clean merge verifies the merge commit, moves main with --ff-only, and logs it as merge:<cardId>", async () => {
  const f = fixture();
  await approve(f);
  const cardHead = headOf(f.cardPath);
  const result = await run(depsOf(f, { checks: ["test -f src/feature.ts"] }), f.card.id);
  expect(result.kind).toBe("merged");
  const merged = headOf(f.root);
  expect(result).toEqual({ kind: "merged", sha: merged });
  expect(parents(f.root, merged)).toEqual([f.base, cardHead]);
  expect(git(f.root, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(readFileSync(join(f.root, "src/feature.ts"), "utf8")).toBe("feature\n");
  expect(f.moves).toEqual([
    { id: 1, projectId: f.card.projectId, ref: "refs/heads/main", oldSha: f.base, newSha: merged, reason: `merge:${f.card.id}` },
  ]);
  expect(f.card.mergeState).toBe("merged");
  expect(f.card.mergedSha).toBe(merged);
  expect(f.mergedCalls).toEqual([f.card.id]);
  // The check ran in the merge worktree, on exactly the merged commit.
  expect(f.checkRuns).toEqual(["test -f src/feature.ts"]);
  const mergeDir = join(f.root, ".aftermath", "merge", f.card.projectId);
  expect(headOf(mergeDir)).toBe(merged);
  // The checkout stays clean (the merge folder is under the excluded `.aftermath/`).
  expect(git(f.root, "status", "--porcelain")).toBe("");
});

// AFT-596: a service the checks need that does not answer holds the card (waiting, an environment
// problem: no check runs, nothing sent back, no round), and the next pass merges once it answers.
test("a service down holds the merge as waiting with the service named; once it answers the card merges", async () => {
  const f = fixture();
  await approve(f);
  let up = false;
  const deps = depsOf(f, {
    checks: ["true"],
    environment: () => Effect.succeed({ files: "", services: "Postgres 127.0.0.1:5437" }),
    servicesDown: (text) =>
      Effect.sync(() => (up ? [] : parseServices(text))),
  });
  const held = await run(deps, f.card.id);
  expect(held).toEqual({
    kind: "waiting",
    reason: expect.stringMatching(/^Postgres at 127\.0\.0\.1:5437 is not reachable\. Start it/),
  });
  expect(f.card.mergeState).toBe("waiting");
  expect(f.checkRuns).toEqual([]);
  expect(f.sentBack).toEqual([]);
  // Never counted toward the retry limit: many passes later it still waits, never failed.
  for (let i = 0; i < 5; i += 1) expect((await run(deps, f.card.id)).kind).toBe("waiting");
  up = true;
  expect((await run(deps, f.card.id)).kind).toBe("merged");
  expect(f.checkRuns).toEqual(["true"]);
});

test("the declared gitignored files are copied from the checkout into the merge tree before the checks", async () => {
  const f = fixture();
  await approve(f);
  writeFileSync(join(f.root, ".env"), "SECRET=main\n");
  appendFileSync(join(f.root, ".git", "info", "exclude"), "/.env\n");
  const result = await run(
    depsOf(f, {
      checks: ["grep -q SECRET=main .env"],
      check: (command, cwd) => (readFileSync(join(cwd, ".env"), "utf8") === "SECRET=main\n" ? { kind: "passed" } : { kind: "failed", exitCode: 1, tail: command, timedOut: false }),
      environment: () => Effect.succeed({ files: ".env", services: "" }),
    }),
    f.card.id,
  );
  expect(result.kind).toBe("merged");
  // The merged checkout still has no tracked .env (it was only in the merge tree).
  expect(git(f.root, "ls-files", ".env")).toBe("");
});

// Harness 2026-12-14 (card "main's test baseline is empty"): the merge check's affected e2e run is
// main's result at the merged commit once it lands: every test it passed or failed is recorded.
test("the merge check's affected e2e results are main's baseline at the merged commit, once merged", async () => {
  const f = fixture();
  await approve(f);
  const e2e = "node scripts/board-e2e.mjs --base main --output .aftermath/merge-e2e";
  const recorded: Array<{ projectId: string; sha: string; results: ReadonlyArray<{ name: string; failed: boolean }> }> = [];
  const result = await run(
    depsOf(f, {
      checks: [e2e],
      check: (command, cwd) => {
        if (command === e2e) {
          const out = join(cwd, ".aftermath", "merge-e2e");
          mkdirSync(out, { recursive: true });
          writeFileSync(
            join(out, "report.json"),
            JSON.stringify({
              schemaVersion: "report-1",
              run: {
                results: [
                  { file: "e2e/a.spec.ts", titlePath: ["passes"], status: "passed" },
                  { file: "e2e/b.spec.ts", titlePath: ["red on main"], status: "failed", preExistingOnMain: true },
                ],
                summary: { selected: 2, passed: 1, failed: 0 },
              },
            }),
          );
        }
        return { kind: "passed" } as const;
      },
      mergedTestResults: (projectId, sha, results) => Effect.sync(() => void recorded.push({ projectId, sha, results })),
    }),
    f.card.id,
  );
  expect(result.kind).toBe("merged");
  expect(recorded).toEqual([
    {
      projectId: f.card.projectId,
      sha: headOf(f.root),
      results: [
        { name: "e2e/a.spec.ts › passes", failed: false },
        { name: "e2e/b.spec.ts › red on main", failed: true },
      ],
    },
  ]);
});

test("the merge worktree is reused: a second merge resets it to the new merge commit", async () => {
  const f = fixture();
  await approve(f);
  await run(depsOf(f), f.card.id);
  const mergeDir = join(f.root, ".aftermath", "merge", f.card.projectId);
  writeFileSync(join(mergeDir, "leftover.txt"), "x");
  // A second card of the same project.
  const path2 = join(f.root, ".aftermath", "worktrees", "second");
  git(f.root, "worktree", "add", "-q", "-b", "aftermath/second", path2, "main");
  const base2 = headOf(f.root);
  commitFile(path2, "src/second.ts", "second\n");
  const g: Fixture = {
    ...f,
    cardPath: path2,
    base: base2,
    card: { ...f.card, id: "card-second", mergeState: "queued", worktree: { path: path2, branch: "aftermath/second", baseSha: base2, baseRef: "main" } },
    moves: [],
    mergedCalls: [],
    checkRuns: [],
    states: [],
    sentBack: [],
  };
  await approve(g);
  expect((await run(depsOf(g), g.card.id)).kind).toBe("merged");
  expect(headOf(mergeDir)).toBe(headOf(f.root));
  expect(existsSync(join(mergeDir, "leftover.txt"))).toBe(false);
});

test("a test file a test turn committed after the approval still merges", async () => {
  const f = fixture();
  await approve(f);
  commitFile(f.cardPath, "src/feature.test.ts", "test\n");
  const result = await run(depsOf(f), f.card.id);
  expect(result.kind).toBe("merged");
  expect(existsSync(join(f.root, "src/feature.test.ts"))).toBe(true);
});

test("a product change after the approval is refused: nothing moves", async () => {
  const f = fixture();
  await approve(f);
  commitFile(f.cardPath, "src/feature.ts", "changed after review\n");
  const result = await run(depsOf(f), f.card.id);
  expect(result).toEqual({ kind: "refused", reason: NOT_APPROVED_REASON });
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
  expect(f.card.mergeState).toBe("failed");
});

test("an owner-queued card skips the approval check (not the others)", async () => {
  const f = fixture();
  f.card.queuedBy = "owner";
  expect((await run(depsOf(f), f.card.id)).kind).toBe("merged");
  const g = fixture();
  g.card.queuedBy = "owner";
  writeFileSync(join(g.cardPath, "src/feature.ts"), "uncommitted\n");
  expect((await run(depsOf(g), g.card.id)).kind).toBe("refused");
});

test("a card moved out of Done before the move: no move, nothing logged", async () => {
  const f = fixture();
  await approve(f);
  const deps = depsOf(f, {
    beforeMove: () =>
      Effect.sync(() => {
        // Cards.move clears the queue fields on the way out of Done.
        f.card.column = "in_progress";
        f.card.mergeState = null;
      }),
  });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("skipped");
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
  expect(f.mergedCalls).toEqual([]);
});

test("a card committed to mid-merge: no move, back to queued so the next pass re-pins it", async () => {
  const f = fixture();
  await approve(f);
  const deps = depsOf(f, { beforeMove: () => Effect.sync(() => void commitFile(f.cardPath, "src/late.ts", "late\n")) });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("skipped");
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
  expect(f.card.mergeState).toBe("queued");
});

test("a conflict sends the card back with the markers in its worktree and base_sha = M", async () => {
  const f = fixture({ "shared.txt": "one\ncard\nthree\n" });
  await approve(f);
  const target = commitFile(f.root, "shared.txt", "one\nmain\nthree\n");
  const result = await run(depsOf(f), f.card.id);
  expect(result).toEqual({ kind: "conflict", files: ["shared.txt"] });
  expect(headOf(f.root)).toBe(target);
  expect(f.moves).toEqual([]);
  expect(f.sentBack).toEqual([{ kind: "conflict", note: conflictNote("main", ["shared.txt"]), baseSha: target }]);
  expect(f.sentBack[0]?.note).toBe("Conflict with main in: shared.txt. Resolve the markers and commit the merge.");
  const text = readFileSync(join(f.cardPath, "shared.txt"), "utf8");
  expect(text).toContain("<<<<<<<");
  expect(text).toContain(">>>>>>>");
  // The merge is in progress in the card's worktree: committing it completes it.
  expect(git(f.cardPath, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toBe(target);
  // Resolving and committing leaves only the card's own change against the new base.
  writeFileSync(join(f.cardPath, "shared.txt"), "one\ncard\nthree\n");
  git(f.cardPath, "add", "shared.txt");
  git(f.cardPath, "commit", "-q", "--no-edit");
  expect(git(f.cardPath, "diff", "--name-only", target, "HEAD")).toBe("shared.txt");
  expect(git(f.cardPath, "diff", target, "HEAD", "--", "shared.txt")).toContain("+card");
});

test("a conflict the engine does not send back (a run is live): the merge into the card is undone, the card waits (no loop)", async () => {
  const f = fixture({ "shared.txt": "one\ncard\nthree\n" });
  await approve(f);
  commitFile(f.root, "shared.txt", "one\nmain\nthree\n");
  const cardHead = headOf(f.cardPath);
  const result = await run(depsOf(f, { sendBack: () => Effect.succeed(false) }), f.card.id);
  expect(result).toEqual({ kind: "waiting", reason: RUN_LIVE_REASON });
  expect(f.card.column).toBe("merge");
  // `waiting`: retried on the sync cycle only, so a board-change pass does not pick it again.
  expect(f.card.mergeState).toBe("waiting");
  expect(headOf(f.cardPath)).toBe(cardHead);
  expect(git(f.cardPath, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(f.cardPath, "shared.txt"), "utf8")).toBe("one\ncard\nthree\n");
});

test("a conflict git cannot merge into the card (its index is locked): the card waits, never left merging", async () => {
  const f = fixture({ "shared.txt": "one\ncard\nthree\n" });
  await approve(f);
  commitFile(f.root, "shared.txt", "one\nmain\nthree\n");
  const cardHead = headOf(f.cardPath);
  const lock = join(git(f.cardPath, "rev-parse", "--absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  const result = await run(depsOf(f), f.card.id);
  rmSync(lock);
  // Reported with git's own message; nothing sent back, so `base_sha` is not moved to M.
  expect(result.kind).toBe("waiting");
  const reason = result.kind === "waiting" ? result.reason : "";
  expect(reason.startsWith(`${CARD_MERGE_FAILED_REASON}: `)).toBe(true);
  expect(reason).toMatch(/fatal: .*index/);
  expect(f.card.mergeState).toBe("waiting");
  expect(f.sentBack).toEqual([]);
  expect(f.card.worktree?.baseSha).toBe(f.base);
  expect(() => git(f.cardPath, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
  expect(headOf(f.cardPath)).toBe(cardHead);
  expect(git(f.cardPath, "status", "--porcelain")).toBe("");
});

test("a failing check the engine does not send back (a run is live): the card waits, never left merging", async () => {
  const f = fixture();
  await approve(f);
  const deps = depsOf(f, {
    sendBack: () => Effect.succeed(false),
    check: () => ({ kind: "failed", exitCode: 1, tail: "boom", timedOut: false }),
  });
  const result = await run(deps, f.card.id);
  expect(result).toEqual({ kind: "waiting", reason: RUN_LIVE_REASON });
  expect(f.card.column).toBe("merge");
  expect(f.card.mergeState).toBe("waiting");
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
});

test("a check fails while the card got a new commit: not sent back (no round spent), queued again", async () => {
  const f = fixture();
  await approve(f);
  const deps = depsOf(f, {
    check: () => {
      commitFile(f.cardPath, "src/feature.test.ts", "test\n");
      return { kind: "failed", exitCode: 1, tail: "old head failed", timedOut: false };
    },
  });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("skipped");
  expect(f.sentBack).toEqual([]);
  expect(f.card.column).toBe("merge");
  expect(f.card.mergeState).toBe("queued");
  expect(headOf(f.root)).toBe(f.base);
});

test("a merge worktree whose .git pointer was rewritten is not trusted: deleted and made again before git runs there", async () => {
  const f = fixture();
  await approve(f);
  await run(depsOf(f), f.card.id);
  const mergeDir = join(f.root, ".aftermath", "merge", f.card.projectId);
  // What a check's code could try: point the worktree's `.git` at a git dir of its own.
  // A git dir of its own whose work tree is the merge folder, so `rev-parse --show-toplevel` there
  // still answers the merge folder: only the pointer check (`worktreeGitDir`) tells it apart.
  const evilRepo = join(dir, `evil${n}`);
  git(dir, "init", "-q", evilRepo);
  const evil = join(evilRepo, ".git");
  git(evilRepo, "config", "core.worktree", mergeDir);
  writeFileSync(join(mergeDir, ".git"), `gitdir: ${evil}\n`);
  expect(git(mergeDir, "rev-parse", "--path-format=absolute", "--show-toplevel")).toBe(mergeDir);
  writeFileSync(join(mergeDir, "leftover.txt"), "x");
  const path2 = join(f.root, ".aftermath", "worktrees", "after");
  git(f.root, "worktree", "add", "-q", "-b", "aftermath/after", path2, "main");
  const base2 = headOf(f.root);
  commitFile(path2, "src/after.ts", "after\n");
  const g: Fixture = {
    ...f,
    cardPath: path2,
    base: base2,
    card: { ...f.card, id: "card-after", mergeState: "queued", worktree: { path: path2, branch: "aftermath/after", baseSha: base2, baseRef: "main" } },
    moves: [],
    mergedCalls: [],
    checkRuns: [],
    states: [],
    sentBack: [],
  };
  await approve(g);
  expect((await run(depsOf(g), g.card.id)).kind).toBe("merged");
  expect(readFileSync(join(mergeDir, ".git"), "utf8")).not.toContain(evil);
  expect(existsSync(join(mergeDir, "leftover.txt"))).toBe(false);
  expect(headOf(mergeDir)).toBe(headOf(f.root));
});

test("a failing check: no move, the card goes back with the command and the output's tail", async () => {
  const f = fixture();
  await approve(f);
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
  const deps = depsOf(f, {
    checks: ["pnpm install --prefer-offline", "npx vp run -r typecheck", "never runs"],
    check: (command) =>
      command === "npx vp run -r typecheck" ? { kind: "failed", exitCode: 2, tail: lines.split("\n").slice(-80).join("\n"), timedOut: false } : { kind: "passed" },
  });
  const result = await run(deps, f.card.id);
  expect(result).toEqual({ kind: "check-failed", check: "npx vp run -r typecheck" });
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
  // A leftover install entry is the harness's step, never run as a check. The failure is checked
  // on main alone too (board steward): it passes there, so the card's change is at fault.
  expect(f.checkRuns).toEqual(["npx vp run -r typecheck", "main: npx vp run -r typecheck"]);
  const back = f.sentBack[0];
  expect(back?.kind).toBe("check-failed");
  expect(back?.note.startsWith("Merge check failed: npx vp run -r typecheck (exit 2)\n\nline 21\n")).toBe(true);
  expect(back?.note.endsWith("line 100")).toBe(true);
});

test("AFT-598: a failing check names a board Node far from the tree's .nvmrc", async () => {
  const f = fixture();
  await approve(f);
  const trees: string[] = [];
  const deps = depsOf(f, {
    checks: ["npm test"],
    check: () => ({ kind: "failed", exitCode: 1, tail: "localStorage is not a function", timedOut: false }),
  });
  const result = await run(
    { ...deps, nodeHint: async (tree) => (trees.push(tree), "Hint: the board ran Node 26.8.0, and the project asks for 20 (.nvmrc).") },
    f.card.id,
  );
  expect(result).toEqual({ kind: "check-failed", check: "npm test" });
  expect(trees.length).toBeGreaterThan(0);
  expect(f.sentBack[0]?.note).toBe(
    "Merge check failed: npm test (exit 1)\n\nlocalStorage is not a function\n\nHint: the board ran Node 26.8.0, and the project asks for 20 (.nvmrc).",
  );
});

/** The fixture as a pnpm project: a lockfile and package.json on main, an install in the checkout. */
const pnpmFixture = (cardFiles: Record<string, string> = { "src/feature.ts": "feature\n" }) => {
  const f = fixture(cardFiles);
  appendFileSync(join(f.root, ".git", "info", "exclude"), "node_modules/\n");
  return f;
};
const pnpmBase = (f: Fixture) => {
  // On main before the card's commit: rebase the card onto it so both trees share the inputs.
  commitFile(f.root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  commitFile(f.root, "package.json", '{"name":"p"}\n');
  mkdirSync(join(f.root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(f.root, "node_modules", "dep", "index.js"), "dep\n");
  mkdirSync(join(f.root, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(f.root, "node_modules", ".pnpm", "lock.yaml"), "lockfileVersion: '9.0'\n");
  git(f.cardPath, "rebase", "-q", "main");
  const base = headOf(f.root);
  f.card.worktree = f.card.worktree === null ? null : { ...f.card.worktree, baseSha: base };
  return base;
};

test("the dependency step runs before the checks: identical inputs clone the checkout's node_modules (no symlink)", async () => {
  const f = pnpmFixture();
  const base = pnpmBase(f);
  f.approval = { files: await Effect.runPromise(changedFiles(f.cardPath, base)) };
  let sawDeps = false;
  const result = await run(
    depsOf(f, {
      checks: ["test -f node_modules/dep/index.js"],
      check: (command, cwd) => {
        sawDeps = existsSync(join(cwd, "node_modules", "dep", "index.js")) && !lstatSync(join(cwd, "node_modules")).isSymbolicLink();
        return { kind: "passed" };
      },
    }),
    f.card.id,
  );
  expect(result.kind).toBe("merged");
  expect(sawDeps).toBe(true);
  expect(f.states.map((s) => s.reason)).toContain(DEPS_STEP_LABEL);
});

test("AFT-576: a failing dependency install is the owner's at once: failed with the tail (no silent wait), never sent back, no check runs", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# card's dep\n" });
  // The card's lockfile differs from main's (main has none): the install path.
  await approve(f);
  const installs: string[] = [];
  const result = await run(
    depsOf(f, {
      checks: ["npx vp run -r typecheck"],
      installDeps: (spec) =>
        prepareDependencies({
          ...spec,
          install: (cwd) =>
            Effect.sync(() => {
              installs.push(cwd);
              return { kind: "failed", exitCode: 1, tail: "ERR_PNPM_FETCH_404", timedOut: false } as const;
            }),
        }),
    }),
    f.card.id,
  );
  expect(result.kind).toBe("failed");
  const reason = result.kind === "failed" ? result.reason : "";
  expect(reason.startsWith("Dependency install failed (exit 1)\n\nCommand: pnpm with current install")).toBe(true);
  expect(reason.endsWith("\n\nERR_PNPM_FETCH_404")).toBe(true);
  expect(installs).toEqual([join(f.root, ".aftermath", "merge", f.card.projectId)]);
  expect(f.sentBack).toEqual([]);
  expect(f.checkRuns).toEqual([]);
  expect(f.card.column).toBe("merge");
  expect(f.card.mergeState).toBe("failed");
  expect(f.states.at(-1)).toEqual({ state: "failed", reason });
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
});

test("2026-12-10: a merge that changes the lockfile re-installs main after the move, under the git lock", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# card's dep\n" });
  // Main is installed (from no lockfile of its own); the card brings the lockfile.
  mkdirSync(join(f.root, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(f.root, "node_modules", ".pnpm", "lock.yaml"), "lockfileVersion: '9.0'\n");
  await approve(f);
  const events: string[] = [];
  const failures: string[] = [];
  const deps = (outcome: CheckOutcome) =>
    depsOf(f, {
      withGit: (_p, e) => Effect.sync(() => void events.push("git-lock")).pipe(Effect.andThen(e)),
      installDeps: () => Effect.succeed({ kind: "installed" } as const),
      refreshMain: (root) =>
        refreshMainInstall({
          root,
          install: (cwd) =>
            Effect.sync(() => {
              events.push(`install:${cwd === f.root ? "root" : cwd}:${headOf(f.root) === f.base ? "before" : "after"}`);
              return outcome;
            }),
        }),
      mainInstallFailed: (_id, reason) => Effect.sync(() => void failures.push(reason)),
    });
  const result = await run(deps({ kind: "failed", exitCode: 1, timedOut: false, tail: "ERR_PNPM_FETCH" }), f.card.id);
  expect(result.kind).toBe("merged");
  // Main's lockfile now has the card's dep while its install does not: the install ran, after the move.
  expect(events.slice(-2)).toEqual(["git-lock", "install:root:after"]);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toContain("ERR_PNPM_FETCH");
  expect(f.mergedCalls).toEqual([f.card.id]);
});

test("a lockfile the card left out of date is the card's fault: sent back like a failed check", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
  await approve(f);
  const result = await run(
    depsOf(f, {
      installDeps: (spec) =>
        prepareDependencies({
          ...spec,
          install: () =>
            Effect.succeed({ kind: "failed", exitCode: 1, tail: "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\"", timedOut: false } as const),
        }),
    }),
    f.card.id,
  );
  expect(result).toEqual({ kind: "check-failed", check: DEPS_STEP_LABEL });
  expect(f.sentBack[0]?.note.startsWith("Dependency install failed (exit 1)\n\nCommand: ")).toBe(true);
  expect(f.sentBack[0]?.note.endsWith("\n\nERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\"")).toBe(true);
  expect(f.checkRuns).toEqual([]);
  expect(headOf(f.root)).toBe(f.base);
});

test("a merge that changes the pnpm config: failed with an attention for the owner (no retry clears it), never sent back", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", ".npmrc": "store-dir=/elsewhere\n" });
  await approve(f);
  let installs = 0;
  const refused: string[] = [];
  const deps = depsOf(f, {
    installDeps: (spec) => prepareDependencies({ ...spec, install: () => Effect.sync(() => (installs += 1, { kind: "passed" } as const)) }),
  });
  const result = await run(
    {
      ...deps,
      refuse: (id, reason) => Effect.sync(() => void refused.push(reason)).pipe(Effect.andThen(deps.refuse(id, reason))),
    },
    f.card.id,
  );
  expect(result).toEqual({ kind: "failed", reason: CONFIG_CHANGED_REASON });
  expect(refused).toEqual([CONFIG_CHANGED_REASON]);
  expect(installs).toBe(0);
  expect(f.sentBack).toEqual([]);
  expect(f.card.column).toBe("merge");
  expect(f.card.mergeState).toBe("failed");
  expect(f.checkRuns).toEqual([]);
});

test("AFT-576: a failed dependency install sets needs-you at once with the mismatch named, and is never retried silently", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# card\n" });
  await approve(f);
  const refused: string[] = [];
  const harness: HarnessFailure[] = [];
  const pin = { name: "pnpm", version: "10.18.2", source: "packageManager" } as const;
  let installs = 0;
  const deps = depsOf(f, {
    installDeps: (spec) =>
      prepareDependencies({
        ...spec,
        // The board has pnpm 11 on PATH and no corepack: the project's pnpm@10.18.2 cannot run.
        resolveManager: () => Promise.resolve({ kind: "unavailable", pin, found: "11.2.0" }),
        install: () =>
          Effect.sync(() => {
            installs += 1;
            return { kind: "failed", exitCode: 1, tail: "ERR_PNPM_BAD_PM_VERSION This project is configured to use 10.18.2 of pnpm", timedOut: false } as const;
          }),
      }),
  });
  const result = await run(
    {
      ...deps,
      refuse: (id, reason) => Effect.sync(() => void refused.push(reason)).pipe(Effect.andThen(deps.refuse(id, reason))),
      harnessFailure: (_id, failure) => Effect.sync(() => (harness.push(failure), { stopped: false, harnessCardId: null, message: failure.detail })),
    },
    f.card.id,
  );
  // Needs-you (failed, with an attention) on the first failure: not a silent `waiting` retry.
  expect(result.kind).toBe("failed");
  expect(f.card.mergeState).toBe("failed");
  expect(refused).toHaveLength(1);
  // AFT-598: the message names the project and the card (it can reach another project's chat).
  expect(refused[0]).toMatch(/^Package manager mismatch in project \S+ \(card [^)]+\): the project wants pnpm@10\.18\.2, the board has pnpm 11\.2\.0/);
  expect(refused[0]).not.toContain("npm install -g corepack");
  expect(harness).toEqual([]);
  expect(installs).toBe(0);
  expect(f.sentBack).toEqual([]);
  // The queue's own passes retry only `queued` and `waiting` cards: this one waits for Retry.
  expect(retriedMergeWait(f.states.at(-1)?.reason ?? "")).toBe(false);
});

test("AFT-576: an install that ran and failed names the command, the manager it ran and the one the project asks for", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# card\n" });
  await approve(f);
  const pin = { name: "pnpm", version: "10.18.2", source: "packageManager" } as const;
  const commands: string[] = [];
  const deps = depsOf(f, {
    installDeps: (spec) =>
      prepareDependencies({
        ...spec,
        resolveManager: () => Promise.resolve({ kind: "corepack", pin, corepack: "/opt/corepack" }),
        ensureManager: () => Promise.resolve(null),
        install: (_cwd, command) =>
          Effect.sync(() => {
            commands.push(command);
            return { kind: "failed", exitCode: 1, tail: "ERR_PNPM_META_FETCH_FAIL registry down", timedOut: false } as const;
          }),
      }),
  });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("failed");
  expect(commands).toHaveLength(1);
  expect(commands[0]!.startsWith("/opt/corepack pnpm@10.18.2 install --frozen-lockfile")).toBe(true);
  const reason = f.states.at(-1)?.reason ?? "";
  expect(reason).toContain(`Command: ${commands[0]}`);
  expect(reason).toContain("The board ran: pnpm@10.18.2 (through corepack)");
  expect(reason).toContain("The project asks for: pnpm@10.18.2");
  expect(reason).toContain("ERR_PNPM_META_FETCH_FAIL registry down");
});

test("AFT-576: the merge checks run the pinned manager (its offline env in the sandbox); a pin that cannot run is the owner's, no check run", async () => {
  const f = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# card\n" });
  await approve(f);
  const envs: Array<Readonly<Record<string, string>> | undefined> = [];
  const pinEnv = { COREPACK_ENABLE_NETWORK: "0", PATH: "/merge/node_modules/.cache/aftermath-corepack/shims:/usr/bin" };
  const base = depsOf(f, { checks: ["pnpm run test"], installDeps: () => Effect.succeed({ kind: "installed" } as const) });
  const trees: string[] = [];
  const result = await run(
    {
      ...base,
      pinnedCheckEnv: async (_root, tree) => (trees.push(tree), { ok: true, env: pinEnv }),
      runCheck: (spec) => Effect.sync((): CheckOutcome => (envs.push(spec.env), { kind: "passed" })),
    },
    f.card.id,
  );
  expect(result.kind).toBe("merged");
  expect(trees).toEqual([join(f.root, ".aftermath", "merge", f.card.projectId)]);
  expect(envs).toHaveLength(1);
  expect(envs[0]).toMatchObject(pinEnv);

  const g = pnpmFixture({ "src/feature.ts": "feature\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# card\n" });
  await approve(g);
  const mismatch = "Package manager mismatch: the project wants pnpm@10.18.2, the board has pnpm 11.2.0";
  const refused = await run(
    {
      ...depsOf(g, { checks: ["pnpm run test"], installDeps: () => Effect.succeed({ kind: "installed" } as const) }),
      pinnedCheckEnv: async () => ({ ok: false, reason: mismatch }),
    },
    g.card.id,
  );
  expect(refused).toEqual({ kind: "failed", reason: mismatch });
  expect(g.card.mergeState).toBe("failed");
  expect(g.checkRuns).toEqual([]);
  expect(g.sentBack).toEqual([]);
});

test("no check to run (no touched package for the unit tests): no dependency step either", async () => {
  const f = pnpmFixture();
  await approve(f);
  let installs = 0;
  const result = await run(
    depsOf(f, {
      checks: [AFFECTED_UNIT_TESTS],
      installDeps: () => Effect.sync(() => (installs += 1, { kind: "installed" } as const)),
    }),
    f.card.id,
  );
  expect(result.kind).toBe("merged");
  expect(installs).toBe(0);
});

test("the merge worktree is cleaned of ignored files too (what the last checks left) before the next merge", async () => {
  const f = fixture();
  await approve(f);
  expect((await run(depsOf(f), f.card.id)).kind).toBe("merged");
  const mergeDir = join(f.root, ".aftermath", "merge", f.card.projectId);
  appendFileSync(join(f.root, ".git", "info", "exclude"), "planted.npmrc\n");
  writeFileSync(join(mergeDir, "planted.npmrc"), "store-dir=/elsewhere\n");
  const path2 = join(f.root, ".aftermath", "worktrees", "after-x");
  git(f.root, "worktree", "add", "-q", "-b", "aftermath/after-x", path2, "main");
  const base2 = headOf(f.root);
  commitFile(path2, "src/after.ts", "after\n");
  const g: Fixture = {
    ...f,
    cardPath: path2,
    base: base2,
    card: { ...f.card, id: "card-after-x", mergeState: "queued", worktree: { path: path2, branch: "aftermath/after-x", baseSha: base2, baseRef: "main" } },
    moves: [],
    mergedCalls: [],
    checkRuns: [],
    states: [],
    sentBack: [],
  };
  await approve(g);
  expect((await run(depsOf(g), g.card.id)).kind).toBe("merged");
  expect(existsSync(join(mergeDir, "planted.npmrc"))).toBe(false);
});

test("the checks get npm's cache pointed inside the merge worktree", async () => {
  const f = fixture();
  await approve(f);
  const envs: Array<Readonly<Record<string, string>> | undefined> = [];
  const deps = depsOf(f);
  const result = await run(
    {
      ...deps,
      runCheck: (spec) =>
        Effect.sync((): CheckOutcome => {
          envs.push(spec.env);
          return { kind: "passed" };
        }),
    },
    f.card.id,
  );
  expect(result.kind).toBe("merged");
  expect(envs[0]?.npm_config_cache).toBe(join(f.root, ".aftermath", "merge", f.card.projectId, "node_modules", ".cache", "aftermath-merge-check", "npm"));
});

test("the checks run for real in the merge worktree (sandbox off in the test): a failing command fails", async () => {
  const f = fixture();
  await approve(f);
  // Fails only with the card's change (main alone passes it: board steward's check on main).
  const failing = "sh -c 'if test -f src/feature.ts; then echo boom; exit 3; fi'";
  const { runCheck: _drop, ...deps } = depsOf(f, { checks: ["test -f src/feature.ts", failing] });
  const result = await run(deps, f.card.id);
  expect(result).toEqual({ kind: "check-failed", check: failing });
  expect(f.sentBack[0]?.note).toBe(`Merge check failed: ${failing} (exit 3)\n\nboom`);
});

test("board steward: a check that fails on main alone too (for real): main is red, the card holds", async () => {
  const f = fixture();
  await approve(f);
  const { runCheck: _drop, ...deps } = depsOf(f, { checks: ["echo boom; exit 3"] });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("waiting");
  expect(f.sentBack).toEqual([]);
  expect(f.card.mergeState).toBe("waiting");
});

describe("board steward: while main is red, a card waiting to merge holds instead of failing", () => {
  const failed = { kind: "failed", exitCode: 1, tail: "1 test failed", timedOut: false } as const;

  test("the failing check fails on main too: held (waiting, main's commit named), never sent back, no round", async () => {
    const f = fixture();
    await approve(f);
    const held: string[] = [];
    const deps = depsOf(f, {
      checks: ["npm test"],
      check: () => failed,
      mainCheck: () => failed,
      held: (_id, why) => Effect.sync(() => void held.push(why)),
    });
    const result = await run(deps, f.card.id);
    const reason = mainRedHoldReason(f.base, "npm test fails on main too: main's code is red");
    expect(result).toEqual({ kind: "waiting", reason });
    expect(f.sentBack).toEqual([]);
    expect(f.states.at(-1)).toEqual({ state: "waiting", reason });
    expect(held).toEqual(["npm test fails on main too: main's code is red"]);
    expect(heldAtSha(reason)).toBe(f.base.slice(0, 12));
    // Not the queue failing (no "Merge queue is stuck" notice).
    expect(transientMergeWait(reason)).toBe(true);
  });

  test("AFT-594: main fails the check because of the environment (a refused database): the hold says so, not code", async () => {
    const f = fixture();
    await approve(f);
    const held: string[] = [];
    const envFailed = { kind: "failed", exitCode: 1, tail: "Error: connect ECONNREFUSED 127.0.0.1:5437\n 71 failed", timedOut: false } as const;
    const deps = depsOf(f, {
      checks: ["npm test"],
      check: () => envFailed,
      mainCheck: () => envFailed,
      held: (_id, why) => Effect.sync(() => void held.push(why)),
    });
    const result = await run(deps, f.card.id);
    expect(result.kind).toBe("waiting");
    expect(held).toEqual([
      "npm test fails on main too: the merge tree's environment, not code (Error: connect ECONNREFUSED 127.0.0.1:5437); declare the package's requirements in aftermath.merge.json",
    ]);
    expect(mainRedHoldLine(held[0]!)).toContain("main is red (npm test fails on main too: the merge tree's environment, not code");
  });

  test("the nightly's open main-is-red card: held without checking main again", async () => {
    const f = fixture();
    await approve(f);
    const deps = depsOf(f, {
      checks: ["npm test"],
      check: () => failed,
      mainRed: () => Effect.succeed("main is red: login.e2e.ts"),
    });
    const result = await run(deps, f.card.id);
    expect(result).toEqual({ kind: "waiting", reason: mainRedHoldReason(f.base, "the nightly: main is red: login.e2e.ts") });
    expect(f.checkRuns).toEqual(["npm test"]);
    expect(f.sentBack).toEqual([]);
  });

  test("held while main stays where it was: the next pass leaves it waiting (no checks); once main moves it merges", async () => {
    const f = fixture();
    await approve(f);
    let red = true;
    const deps = depsOf(f, {
      checks: ["npm test"],
      check: () => (red ? failed : { kind: "passed" }),
      mainCheck: () => (red ? failed : { kind: "passed" }),
    });
    expect((await run(deps, f.card.id)).kind).toBe("waiting");
    f.card.mergeReason = f.states.at(-1)?.reason ?? null;
    const runs = f.checkRuns.length;
    expect((await run(deps, f.card.id)).kind).toBe("waiting");
    expect(f.checkRuns.length).toBe(runs);
    // Main goes green: the fix lands on main, and the card merges on its next pass.
    red = false;
    commitFile(f.root, "src/fix.ts", "fix\n");
    expect((await run(deps, f.card.id)).kind).toBe("merged");
    expect(f.sentBack).toEqual([]);
  });

  test("main's tree gets its own dependency step before the check runs on it (the reset cleaned the merged tree's)", async () => {
    const f = fixture();
    await approve(f);
    const events: string[] = [];
    const atMain = (cwd: string) => (git(cwd, "rev-parse", "HEAD") === headOf(f.root) ? "main" : "merged");
    const deps = depsOf(f, {
      checks: ["npm test"],
      installDeps: (spec) => Effect.sync(() => (events.push(`install:${atMain(spec.mergePath)}`), { kind: "installed" } as const)),
      runCheck: ({ cwd }) => Effect.sync(() => (events.push(`check:${atMain(cwd)}`), failed)),
    });
    expect((await run(deps, f.card.id)).kind).toBe("waiting");
    expect(events).toEqual(["install:merged", "check:merged", "install:main", "check:main"]);
  });

  test("main's dependency step fails: main's state is unknown, so the card's failure stands (sent back)", async () => {
    const f = fixture();
    await approve(f);
    let installs = 0;
    const deps = depsOf(f, {
      checks: ["npm test"],
      check: () => failed,
      mainCheck: () => failed,
      installDeps: () =>
        Effect.sync(() =>
          ++installs === 1
            ? ({ kind: "installed" } as const)
            : ({ kind: "failed", blame: "harness", reason: "registry down" } as const),
        ),
    });
    expect(await run(deps, f.card.id)).toEqual({ kind: "check-failed", check: "npm test" });
    expect(f.checkRuns).toEqual(["npm test"]);
  });

  test("a hold the nightly made lifts once its main-is-red card closes, even with main where it was", async () => {
    const f = fixture();
    await approve(f);
    let nightly: string | null = "main is red: login.e2e.ts";
    let cardFails = true;
    const deps = depsOf(f, {
      checks: ["npm test"],
      check: () => (cardFails ? failed : { kind: "passed" }),
      mainRed: () => Effect.sync(() => nightly),
    });
    expect((await run(deps, f.card.id)).kind).toBe("waiting");
    f.card.mergeReason = f.states.at(-1)?.reason ?? null;
    expect(heldByNightly(f.card.mergeReason)).toBe(true);
    // Still red: held, no checks.
    const runs = f.checkRuns.length;
    expect((await run(deps, f.card.id)).kind).toBe("waiting");
    expect(f.checkRuns.length).toBe(runs);
    // The nightly's card closed (a flake): the card is checked again and merges.
    nightly = null;
    cardFails = false;
    expect((await run(deps, f.card.id)).kind).toBe("merged");
  });

  test("main is green (the failure is the card's): sent back as before", async () => {
    const f = fixture();
    await approve(f);
    const deps = depsOf(f, { checks: ["npm test"], check: () => failed, mainRed: () => Effect.succeed(null) });
    expect(await run(deps, f.card.id)).toEqual({ kind: "check-failed", check: "npm test" });
  });
});

describe("AFT-593: main's health is known before Merge, with the errors named", () => {
  const TSC_TAIL = "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\nFound 1 error.";
  const tscFailed = { kind: "failed", exitCode: 2, tail: TSC_TAIL, timedOut: false } as const;
  const error: CheckError = {
    file: "src/a.ts",
    line: 12,
    column: 5,
    code: "TS2322",
    message: "Type 'string' is not assignable to type 'number'.",
  };

  test("a red typecheck on main is recorded with its errors, once per main commit; main moving checks again", async () => {
    const f = fixture();
    let red = true;
    const deps = depsOf(f, { checks: ["pnpm typecheck", "npm test"], mainCheck: () => (red ? tscFailed : { kind: "passed" }) });
    const health = await Effect.runPromise(checkMainHealth(deps, f.card.projectId));
    expect(health).toMatchObject({ state: "red", sha: f.base, check: "pnpm typecheck", exitCode: 2, errors: [error] });
    // Only the static check ran on main (the tests are the merge's).
    expect(f.checkRuns).toEqual(["main: pnpm typecheck"]);
    expect(mainHealthOf(f.card.projectId)).toEqual(health);
    // A card's run starting now is told, naming the error.
    expect(startNotice(f.card.projectId, f.card.id, "review")).toContain("- src/a.ts:12 TS2322: Type 'string' is not assignable");
    // Main where it was: nothing runs again.
    await Effect.runPromise(checkMainHealth(deps, f.card.projectId));
    expect(f.checkRuns).toHaveLength(1);
    // The fix lands: main is checked again, and green.
    red = false;
    const fixed = commitFile(f.root, "src/a.ts", "export const a: number = 1;\n");
    expect(await Effect.runPromise(checkMainHealth(deps, f.card.projectId))).toMatchObject({ state: "green", sha: fixed });
    expect(f.checkRuns).toEqual(["main: pnpm typecheck", "main: pnpm typecheck"]);
    expect(startNotice(f.card.projectId, f.card.id, "test")).toBeNull();
  });

  test("AFT-613: a merge whose checks passed makes main green at the merge commit: the next pass does not check it again", async () => {
    const f = fixture();
    await approve(f);
    const deps = depsOf(f, { checks: ["pnpm typecheck", "npm test"] });
    const result = await run(deps, f.card.id);
    expect(result.kind).toBe("merged");
    const merged = headOf(f.root);
    expect(mainHealthOf(f.card.projectId)).toMatchObject({ state: "green", sha: merged });
    const before = f.checkRuns.length;
    expect(await Effect.runPromise(checkMainHealth(deps, f.card.projectId))).toMatchObject({ state: "green", sha: merged });
    expect(f.checkRuns).toHaveLength(before);
  });

  test("AFT-613: a merge that ran no static check leaves main's health to the next pass", async () => {
    const f = fixture();
    await approve(f);
    await run(depsOf(f, { checks: ["npm test"] }), f.card.id);
    expect(mainHealthOf(f.card.projectId)).toBeNull();
  });

  test("no static check configured, or the harness failing: main's health stays unknown", async () => {
    const f = fixture();
    const none = depsOf(f, { checks: ["npm test"] });
    expect(await Effect.runPromise(checkMainHealth(none, f.card.projectId))).toBeNull();
    expect(f.checkRuns).toEqual([]);
    const g = fixture();
    const harness = depsOf(g, {
      checks: ["pnpm typecheck"],
      mainCheck: () => ({ kind: "failed", exitCode: null, tail: "spawn sandbox-exec ENOENT", timedOut: false }),
    });
    expect(await Effect.runPromise(checkMainHealth(harness, g.card.projectId))).toBeNull();
    expect(mainHealthOf(g.card.projectId)).toBeNull();
  });

  test("a queue pass checks main before its merges (board start), paused or not", async () => {
    const f = fixture();
    const deps = depsOf(f, { checks: ["pnpm typecheck"], mainCheck: () => tscFailed });
    const queue = makeMergeQueue(
      {
        ...deps,
        projects: Effect.succeed([f.card.projectId]),
        cards: () => Effect.succeed([]),
        lastMerge: () => Effect.succeed(null),
        paused: () => Effect.succeed(true),
        revertCard: () => Effect.succeed(null),
        mergeRef: () => Effect.succeed(null),
        openFixCard: () => Effect.succeed(null),
        parkReverted: () => Effect.succeed(true),
      },
      Effect.runSync(Scope.make()),
    );
    await Effect.runPromise(queue.start);
    for (let i = 0; i < 100 && queue.busy(); i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(mainHealthOf(f.card.projectId)).toMatchObject({ state: "red", errors: [error] });
  });

  test("the merge hold note and its activity line list main's errors (file:line and message)", async () => {
    const f = fixture();
    await approve(f);
    const held: Array<{ why: string; errors: ReadonlyArray<CheckError> }> = [];
    const deps = depsOf(f, {
      checks: ["pnpm typecheck"],
      check: () => tscFailed,
      mainCheck: () => tscFailed,
      held: (_id, why, _sha, errors) => Effect.sync(() => void held.push({ why, errors })),
    });
    const result = await run(deps, f.card.id);
    const reason = mainRedHoldReason(f.base, "pnpm typecheck fails on main too: main's code is red", [error]);
    expect(result).toEqual({ kind: "waiting", reason });
    expect(reason).toContain("\n\n- src/a.ts:12 TS2322: Type 'string' is not assignable to type 'number'.");
    expect(heldAtSha(reason)).toBe(f.base.slice(0, 12));
    expect(held).toEqual([{ why: "pnpm typecheck fails on main too: main's code is red", errors: [error] }]);
    expect(mainRedHoldLine(held[0]!.why, held[0]!.errors)).toBe(
      "Merge held: main is red (pnpm typecheck fails on main too: main's code is red) → waits, no round spent\n- src/a.ts:12 TS2322: Type 'string' is not assignable to type 'number'.",
    );
  });

  test("a failed check's note lists the parsed errors before the output's tail", () => {
    expect(checkFailedNote("pnpm typecheck", tscFailed)).toBe(
      `Merge check failed: pnpm typecheck (exit 2)\n\nErrors:\n- src/a.ts:12 TS2322: Type 'string' is not assignable to type 'number'.\n\n${TSC_TAIL}`,
    );
    expect(checkFailedNote("npm test", { kind: "failed", exitCode: 1, tail: "1 test failed", timedOut: false })).toBe(
      "Merge check failed: npm test (exit 1)\n\n1 test failed",
    );
  });
});

test("the target moved during the checks: the merge is redone on the new target", async () => {
  const f = fixture();
  await approve(f);
  let moved = "";
  const deps = depsOf(f, {
    check: () => {
      if (moved === "") moved = commitFile(f.root, "other.txt", "owner's commit\n");
      return { kind: "passed" };
    },
  });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("merged");
  const merged = headOf(f.root);
  expect(parents(f.root, merged)[0]).toBe(moved);
  expect(f.checkRuns.length).toBe(2);
  expect(f.moves.map((m) => m.oldSha)).toEqual([moved]);
});

test("overlapping local edits in the checkout: main is not moved, the edit is kept, the card waits", async () => {
  const f = fixture();
  await approve(f);
  mkdirSync(join(f.root, "src"));
  writeFileSync(join(f.root, "src/feature.ts"), "owner's own work\n");
  const result = await run(depsOf(f), f.card.id);
  expect(result).toEqual({ kind: "waiting", reason: LOCAL_CHANGES_REASON });
  expect(headOf(f.root)).toBe(f.base);
  expect(readFileSync(join(f.root, "src/feature.ts"), "utf8")).toBe("owner's own work\n");
  // The refused move is dropped from the log (never offered for undo).
  expect(f.moves).toEqual([]);
  expect(f.card.mergeState).toBe("waiting");
});

test("non-overlapping local edits are kept as they are", async () => {
  const f = fixture();
  await approve(f);
  writeFileSync(join(f.root, "shared.txt"), "one\ntwo\nthree\nowner's edit\n");
  writeFileSync(join(f.root, "notes.txt"), "untracked\n");
  const result = await run(depsOf(f), f.card.id);
  expect(result.kind).toBe("merged");
  expect(readFileSync(join(f.root, "shared.txt"), "utf8")).toBe("one\ntwo\nthree\nowner's edit\n");
  expect(readFileSync(join(f.root, "notes.txt"), "utf8")).toBe("untracked\n");
  expect(existsSync(join(f.root, "src/feature.ts"))).toBe(true);
});

test("the checkout on another branch, or detached: nothing moves, the card waits with the reason", async () => {
  const f = fixture();
  await approve(f);
  git(f.root, "checkout", "-q", "-b", "feature");
  const result = await run(depsOf(f), f.card.id);
  expect(result).toEqual({ kind: "waiting", reason: "the checkout is on feature, not main" });
  expect(git(f.root, "rev-parse", "main")).toBe(f.base);
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);

  git(f.root, "checkout", "-q", "--detach", "main");
  f.card.mergeState = "waiting";
  expect(await run(depsOf(f), f.card.id)).toEqual({ kind: "waiting", reason: "detached HEAD" });
  expect(git(f.root, "rev-parse", "main")).toBe(f.base);
});

test("the checkout's branch moved between the decision and the move (under the locks): redone, not forced", async () => {
  const f = fixture();
  await approve(f);
  let once = false;
  const deps = depsOf(f, {
    beforeMove: () =>
      Effect.sync(() => {
        if (once) return;
        once = true;
        commitFile(f.root, "late.txt", "late\n");
      }),
  });
  const result = await run(deps, f.card.id);
  expect(result.kind).toBe("merged");
  expect(git(f.root, "cat-file", "-e", "HEAD:late.txt")).toBe("");
});

test("boot reconcile: a logged merge of this queueing that landed is merged (no second merge); one that did not is queued", async () => {
  const f = fixture();
  await approve(f);
  const deps = depsOf(f);
  const queuedAt = Date.now();
  await run(deps, f.card.id);
  const merged = headOf(f.root);
  const logged: GitRefMoveRow = {
    id: 1,
    projectId: f.card.projectId,
    ref: "refs/heads/main",
    oldSha: f.base,
    newSha: merged,
    reason: `merge:${f.card.id}`,
    at: queuedAt + 1,
  };
  // The crash: the move happened, the state still says merging (the worktree not yet removed).
  f.card.mergeState = "merging";
  f.card.mergedSha = null;
  f.mergedCalls.length = 0;
  const later = commitFile(f.root, "after.txt", "after\n");
  const since: number[] = [];
  await Effect.runPromise(
    reconcileAtBoot(
      {
        ...deps,
        cards: () => Effect.sync(() => [{ ...f.card, mergeQueuedAt: queuedAt }]),
        lastMerge: (_p, _c, s) => Effect.sync(() => (since.push(s), logged)),
      },
      f.card.projectId,
    ),
  );
  expect(since).toEqual([queuedAt]);
  expect(f.card.mergeState).toBe("merged");
  expect(f.card.mergedSha).toBe(merged);
  expect(f.mergedCalls).toEqual([f.card.id]);
  expect(headOf(f.root)).toBe(later);

  // Logged but never moved (a crash between the record and git): queued again.
  const g = fixture();
  g.card.mergeState = "merging";
  const unlanded: GitRefMoveRow = { ...logged, projectId: g.card.projectId, oldSha: g.base, newSha: headOf(g.cardPath) };
  // `newSha` must be a commit that is not on main: the card head is not.
  await Effect.runPromise(
    reconcileAtBoot(
      {
        ...depsOf(g),
        cards: () => Effect.sync(() => [{ ...g.card, mergeQueuedAt: queuedAt }]),
        lastMerge: () => Effect.succeed(unlanded),
      },
      g.card.projectId,
    ),
  );
  expect(g.card.mergeState).toBe("queued");
  expect(g.mergedCalls).toEqual([]);
});

test("boot reconcile: an EARLIER merge of the card (merged, back to work, queued again) is never taken for this one", async () => {
  // Card X merged as S1, then back to work with new commits, back in Done and queued again; the
  // app crashes while X is `merging`, before its move. S1 is still on main.
  const f = fixture();
  await approve(f);
  const firstQueue = Date.now() - 60_000;
  await run(depsOf(f), f.card.id);
  const s1 = headOf(f.root);
  const s1Move: GitRefMoveRow = {
    id: 1,
    projectId: f.card.projectId,
    ref: "refs/heads/main",
    oldSha: f.base,
    newSha: s1,
    reason: `merge:${f.card.id}`,
    at: firstQueue + 1,
  };
  const newWork = commitFile(f.cardPath, "src/more.ts", "more\n");
  const requeuedAt = Date.now();
  f.card.mergeState = "merging";
  f.card.mergedSha = null;
  f.mergedCalls.length = 0;
  const reconcile = (lastMerge: (p: string, c: string, since: number) => Effect.Effect<GitRefMoveRow | null>) =>
    Effect.runPromise(
      reconcileAtBoot(
        { ...depsOf(f), cards: () => Effect.sync(() => [{ ...f.card, mergeQueuedAt: requeuedAt }]), lastMerge },
        f.card.projectId,
      ),
    );

  // A log that (wrongly) still hands back the old move: its time is before this queueing.
  await reconcile(() => Effect.succeed(s1Move));
  expect(f.card.mergeState).toBe("queued");
  expect(f.mergedCalls).toEqual([]);

  // A move logged after the queueing whose `new_sha` is on main, but the card's head (its new
  // work) is not: still not merged.
  f.card.mergeState = "merging";
  await reconcile(() => Effect.succeed({ ...s1Move, at: requeuedAt + 1 }));
  expect(f.card.mergeState).toBe("queued");
  expect(f.mergedCalls).toEqual([]);
  // The new work and the worktree are untouched.
  expect(headOf(f.cardPath)).toBe(newWork);
  expect(existsSync(f.cardPath)).toBe(true);
});

test("the worker merges the queue in order, one at a time, and skips waiting cards unless retrying", async () => {
  const f = fixture();
  await approve(f);
  const path2 = join(f.root, ".aftermath", "worktrees", "two");
  git(f.root, "worktree", "add", "-q", "-b", "aftermath/two", path2, "main");
  commitFile(path2, "src/two.ts", "two\n");
  const files2 = await Effect.runPromise(changedFiles(path2, f.base));
  const second = {
    ...f.card,
    id: "card-two",
    mergeQueuedAt: 2,
    worktree: { path: path2, branch: "aftermath/two", baseSha: f.base, baseRef: "main" },
  };
  const first = f.card;
  const firstBranch = first.worktree?.branch ?? "";
  type Row = { -readonly [K in keyof MergeCard]: MergeCard[K] } & { mergeQueuedAt: number | null };
  const cards = new Map<string, Row>([
    [first.id, Object.assign(first, { mergeQueuedAt: 1 })],
    [second.id, second],
  ]);
  const order: string[] = [];
  const base = depsOf(f);
  const deps = {
    ...base,
    card: (id: string) => Effect.sync(() => ({ ...(cards.get(id) as Row) })),
    approval: (id: string) => Effect.sync(() => (id === second.id ? { files: files2 } : f.approval)),
    setMerge: (id: string, m: { state: MergeState; reason: string | null; mergedSha?: string }) =>
      Effect.sync(() => {
        const c = cards.get(id);
        if (c !== undefined) c.mergeState = m.state;
      }),
    merged: (id: string) => Effect.sync(() => void order.push(id)),
    projects: Effect.succeed([f.card.projectId]),
    cards: () => Effect.sync(() => [...cards.values()].map((c) => ({ ...c }))),
    lastMerge: () => Effect.succeed(null),
    paused: () => Effect.succeed(false),
    revertCard: () => Effect.succeed(null),
    mergeRef: () => Effect.succeed(null),
    openFixCard: () => Effect.succeed(null),
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const queue = makeMergeQueue(deps, scope);
        yield* queue.kick(f.card.projectId, false);
        // The pass runs forked: wait for both.
        for (let i = 0; i < 300 && order.length < 2; i += 1) yield* Effect.sleep("20 millis");
      }),
    ),
  );
  expect(order).toEqual([first.id, second.id]);
  expect(git(f.root, "log", "--first-parent", "--format=%s", "-2")).toBe(
    `Merge aftermath/two: ${first.title}\nMerge ${firstBranch}: ${first.title}`,
  );
});

test("resolveChecks: the affected-unit-tests entry becomes each touched package with a package.json; an install entry is dropped", () => {
  const has = (p: string) => p !== "apps/nopkg/package.json";
  expect(
    resolveChecks(
      ["pnpm install --prefer-offline", "make lint", AFFECTED_UNIT_TESTS, "pnpm i"],
      ["packages/server/src/a.ts", "packages/server/src/b.ts", "apps/web/x.tsx", "apps/nopkg/y.ts", "README.md"],
      has,
    ),
  ).toEqual([
    { label: "make lint", dir: "", command: "make lint" },
    { label: "unit tests: apps/web", dir: "apps/web", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
    { label: "unit tests: packages/server", dir: "packages/server", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
  ]);
});

test("resolveChecks: the packaging-externals entry runs its script when the merged tree has it, and nothing otherwise", () => {
  const paths = ["packages/server/src/mcp-apps/proxy.ts"];
  expect(resolveChecks([PACKAGING_EXTERNALS], paths, (p) => p === PACKAGING_EXTERNALS_SCRIPT)).toEqual([
    { label: "packaging externals", dir: "", command: "node scripts/check-packaging-externals.mjs" },
  ]);
  // Any change runs it (a new import alone can add an external), not only a package.json one.
  expect(resolveChecks([PACKAGING_EXTERNALS], ["README.md"], () => true)).toHaveLength(1);
  // Another project's tree, without the script: no check run, a note (AFT-562).
  expect(runnableChecks(resolveChecks([PACKAGING_EXTERNALS], paths, () => false))).toEqual([]);
  expect(resolveChecks([PACKAGING_EXTERNALS], paths, () => false)[0]?.skip).toMatch(/^Merge check skipped: packaging-externals/);
});

// ---------------------------------------------------------------------------------------------
// git/merge.ts: a conflict is only a conflict; git failures are reported, never sent back.
// ---------------------------------------------------------------------------------------------

const harness = (root: string) => Effect.runPromise(harnessGit(root));

test("mergeTree: clean → its tree, a real conflict → conflict, a git failure → error with git's message (not a conflict)", async () => {
  const f = fixture({ "shared.txt": "one\ncard\nthree\n" });
  const h = await harness(f.root);
  const cardHead = headOf(f.cardPath);
  expect((await Effect.runPromise(mergeTree(h, f.base, cardHead))).kind).toBe("clean");
  const target = commitFile(f.root, "shared.txt", "one\nmain\nthree\n");
  expect(await Effect.runPromise(mergeTree(h, target, cardHead))).toEqual({ kind: "conflict" });
  // A commit git does not have: git fails (exit 128), which is not a conflict.
  const missing = "0123456789abcdef0123456789abcdef01234567";
  const error = await Effect.runPromise(mergeTree(h, target, missing));
  expect(error.kind).toBe("error");
  expect(error.kind === "error" ? error.message : "").not.toBe("");
});

test("mergeOne: a merge-tree that fails (not a conflict) marks the card failed with git's message, nothing sent back", async () => {
  const f = fixture();
  await approve(f);
  // The pinned head's tree object goes missing: merge-tree cannot read it (a git error).
  const tree = git(f.cardPath, "rev-parse", "HEAD^{tree}");
  const objects = git(f.root, "rev-parse", "--git-common-dir");
  const object = join(f.root, objects, "objects", tree.slice(0, 2), tree.slice(2));
  rmSync(object, { force: true });
  const result = await run(depsOf(f), f.card.id);
  // Either the pin (which reads the tree) or merge-tree reports it; never a conflict send-back.
  expect(f.sentBack).toEqual([]);
  expect(result.kind === "conflict").toBe(false);
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
});

test("mergeTargetIntoCard: a conflict is merged with its files (git merge --no-commit, MERGE_HEAD = M); a locked index fails, nothing started", async () => {
  const f = fixture({ "shared.txt": "one\ncard\nthree\n" });
  const h = await harness(f.root);
  const target = commitFile(f.root, "shared.txt", "one\nmain\nthree\n");
  const lock = join(git(f.cardPath, "rev-parse", "--absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  const locked = await Effect.runPromise(mergeTargetIntoCard(h, f.cardPath, target));
  rmSync(lock);
  expect(locked.kind).toBe("failed");
  expect(locked.kind === "failed" ? locked.started : true).toBe(false);
  expect(() => git(f.cardPath, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
  const merged = await Effect.runPromise(mergeTargetIntoCard(h, f.cardPath, target));
  expect(merged).toEqual({ kind: "merged", files: ["shared.txt"] });
  expect(git(f.cardPath, "rev-parse", "MERGE_HEAD")).toBe(target);
});

// ---------------------------------------------------------------- harness-caused check failures

test("a check the sandbox denies is the harness's: never sent back (no round spent); waits, then stops on the second identical failure", async () => {
  const f = fixture();
  await approve(f);
  const recorded: HarnessFailure[] = [];
  const deps = depsOf(f, {
    checks: ["npx vp test run"],
    check: () => ({ kind: "failed", exitCode: 1, tail: "ps: Operation not permitted", timedOut: false }),
    harnessFailure: (_id, failure) =>
      Effect.sync(() => {
        recorded.push(failure);
        return { stopped: recorded.length >= 2, harnessCardId: recorded.length >= 2 ? "harness-card" : null, message: failure.detail };
      }),
  });
  const reason = "npx vp test run: the sandbox denied the check";
  expect(await run(deps, f.card.id)).toEqual({ kind: "waiting", reason });
  expect(f.sentBack).toEqual([]);
  expect(f.card.column).toBe("merge");
  expect(f.states.at(-1)).toEqual({ state: "waiting", reason });
  expect(recorded).toEqual([{ origin: "harness", where: "npx vp test run", reason: "sandbox-denied", detail: "ps: Operation not permitted", retried: true }]);
  // The sync cycle tries it again: the identical failure stops it (failed, no loop).
  f.card.mergeState = "queued";
  expect(await run(deps, f.card.id)).toEqual({ kind: "failed", reason });
  expect(f.sentBack).toEqual([]);
  expect(f.card.mergeState).toBe("failed");
  expect(headOf(f.root)).toBe(f.base);
  expect(f.moves).toEqual([]);
});

test("a real test failure is still the card's: sent back, the harness not told", async () => {
  const f = fixture();
  await approve(f);
  const recorded: HarnessFailure[] = [];
  const deps = depsOf(f, {
    checks: ["npx vp test run"],
    check: () => ({ kind: "failed", exitCode: 1, tail: "AssertionError: expected 2 to be 3\n Tests  1 failed | 9 passed", timedOut: false }),
    harnessFailure: (_id, failure) =>
      Effect.sync(() => {
        recorded.push(failure);
        return { stopped: false, harnessCardId: null, message: "" };
      }),
  });
  expect(await run(deps, f.card.id)).toEqual({ kind: "check-failed", check: "npx vp test run" });
  expect(f.sentBack.map((b) => b.kind)).toEqual(["check-failed"]);
  expect(recorded).toEqual([]);
});

test("the checks' skipped tests reach the card when they pass; none is null", async () => {
  const f = fixture();
  await approve(f);
  const passed: Array<SandboxSkips | null> = [];
  const skips = { count: 2, tests: [{ name: "needs ps", reason: "the sandbox refuses setuid ps" }] };
  const deps = depsOf(f, {
    checks: ["npx vp test run", "npx vp run -r typecheck"],
    check: (command) => (command === "npx vp test run" ? { kind: "passed", skips } : { kind: "passed" }),
    checksPassed: (_id, s) => Effect.sync(() => void passed.push(s)),
  });
  expect((await run(deps, f.card.id)).kind).toBe("merged");
  expect(passed).toEqual([skips]);

  const g = fixture();
  await approve(g);
  const none: Array<SandboxSkips | null> = [];
  expect((await run(depsOf(g, { checksPassed: (_id, s) => Effect.sync(() => void none.push(s)) }), g.card.id)).kind).toBe("merged");
  expect(none).toEqual([null]);
});

test("AFT-562: a configured affected-e2e-tests on a tree without scripts/board-e2e.mjs is skipped with a note; the merge lands", async () => {
  const f = fixture();
  await approve(f);
  const notes: string[] = [];
  const deps = depsOf(f, {
    checks: [AFFECTED_E2E_TESTS, "true"],
    checkSkipped: (_id, note) => Effect.sync(() => void notes.push(note)),
  });
  expect((await run(deps, f.card.id)).kind).toBe("merged");
  expect(f.checkRuns).toEqual(["true"]);
  expect(notes).toEqual(["Merge check skipped: affected-e2e-tests (this project has no scripts/board-e2e.mjs)"]);
});

// AFT-561: below `MERGE_RETRY_LIMIT` (merge-queue-stuck.test.ts covers the limit itself).
test("a network blip is transient: the card waits (the sync cycle tries again), no harness streak, the error kept", async () => {
  const f = fixture();
  await approve(f);
  const recorded: HarnessFailure[] = [];
  const deps = depsOf(f, {
    checks: ["npx vp test run"],
    check: () => ({ kind: "failed", exitCode: 1, tail: "Error: getaddrinfo ENOTFOUND registry.npmjs.org", timedOut: false }),
    harnessFailure: (_id, failure) =>
      Effect.sync(() => {
        recorded.push(failure);
        return { stopped: true, harnessCardId: "x", message: "" };
      }),
  });
  const reason = "npx vp test run: the network failed (Error: getaddrinfo ENOTFOUND registry.npmjs.org)";
  expect(await run(deps, f.card.id)).toEqual({ kind: "waiting", reason });
  f.card.mergeState = "queued";
  expect(await run(deps, f.card.id)).toEqual({ kind: "waiting", reason });
  expect(recorded).toEqual([]);
  expect(f.sentBack).toEqual([]);
});

// AFT-580: the owner's report: `npm error ENOTFOUND` from `npx vp` in the network-less sandbox.
test("AFT-580: a sandboxed check whose name lookup fails tried to download something: the owner's at once, never retried as transient", async () => {
  const f = fixture();
  await approve(f);
  const recorded: HarnessFailure[] = [];
  const tail = "npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/vp failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org";
  const deps = depsOf(f, {
    checks: ["npx vp test run"],
    sandbox: () => Effect.succeed({} as SandboxPolicy),
    check: () => ({ kind: "failed", exitCode: 1, tail, timedOut: false }),
    harnessFailure: (_id, failure) =>
      Effect.sync(() => {
        recorded.push(failure);
        return { stopped: false, harnessCardId: null, message: "" };
      }),
  });
  const reason = "npx vp test run: the merge check tried to download something: npx vp test run (npm error code ENOTFOUND)";
  expect(await run(deps, f.card.id)).toEqual({ kind: "failed", reason });
  expect(f.states.at(-1)).toEqual({ state: "failed", reason });
  expect(f.card.mergeState).toBe("failed");
  expect(recorded).toEqual([]);
  expect(f.sentBack).toEqual([]);
  expect(f.checkRuns.filter((c) => c.startsWith("main: "))).toEqual([]);
  expect(headOf(f.root)).toBe(f.base);

  // EAI_AGAIN and "network is unreachable" too; a reset connection stays transient.
  const failure = (t: string) => ({ label: "x", exitCode: 1, tail: t, timedOut: false });
  expect(downloadAttemptLine(failure("getaddrinfo EAI_AGAIN registry.yarnpkg.com"))).toBe("getaddrinfo EAI_AGAIN registry.yarnpkg.com");
  expect(downloadAttemptLine(failure("connect ENETUNREACH 1.2.3.4:443 - Network is unreachable"))).not.toBeNull();
  expect(downloadAttemptLine(failure("Error: read ECONNRESET"))).toBeNull();
  // The tests ran and failed (a test of the card's resolves a host): the card's.
  expect(downloadAttemptLine(failure("getaddrinfo ENOTFOUND api.example.com\n Tests  1 failed | 3 passed"))).toBeNull();
});

// ---------------------------------------------------------------------------------------------
// 2026-12-07: the Merge column. Done means "on main": the queue moves a card from Merge into Done
// (`land`) only once its merge landed, or when there is nothing to merge.
// ---------------------------------------------------------------------------------------------

/** `land` as the engine does it: Merge → Done; a merged landing needs `merged` and its sha. */
const landing = (f: Fixture, calls: Array<{ id: string; how: string; state: MergeState | null; sha: string | null }>) =>
  (id: string, how: "merged" | "nothing" | "already") =>
    Effect.sync(() => {
      calls.push({ id, how, state: f.card.mergeState, sha: f.card.mergedSha });
      if (f.card.column !== "merge") return false;
      if (how === "merged" && (f.card.mergeState !== "merged" || f.card.mergedSha === null)) return false;
      f.card.column = "done";
      if (how === "nothing") f.card.mergeState = null;
      return true;
    });

test("Merge column: a clean merge lands the card in Done only after merged_sha is written", async () => {
  const f = fixture();
  await approve(f);
  const calls: Array<{ id: string; how: string; state: MergeState | null; sha: string | null }> = [];
  const result = await run(depsOf(f, { land: landing(f, calls) }), f.card.id);
  expect(result.kind).toBe("merged");
  expect(calls).toEqual([{ id: f.card.id, how: "merged", state: "merged", sha: headOf(f.root) }]);
  expect(f.card.column).toBe("done");
  expect(f.mergedCalls).toEqual([f.card.id]);
});

test("Merge column: a refused, conflicting or failing card never lands in Done", async () => {
  const calls: Array<{ id: string; how: string; state: MergeState | null; sha: string | null }> = [];
  // Refused: changed after its approval.
  const f = fixture();
  await approve(f);
  commitFile(f.cardPath, "src/feature.ts", "changed after review\n");
  expect((await run(depsOf(f, { land: landing(f, calls) }), f.card.id)).kind).toBe("refused");
  expect(f.card.column).toBe("merge");
  // A failing check: sent back to In progress.
  const g = fixture();
  await approve(g);
  const failing = await run(
    depsOf(g, { land: landing(g, calls), check: () => ({ kind: "failed", exitCode: 1, tail: "boom", timedOut: false }) }),
    g.card.id,
  );
  expect(failing.kind).toBe("check-failed");
  expect(g.card.column).toBe("in_progress");
  expect(calls).toEqual([]);
});

test("Merge column: nothing to merge (no worktree, no commits beyond the base) goes on to Done", async () => {
  const calls: Array<{ id: string; how: string; state: MergeState | null; sha: string | null }> = [];
  const f = fixture();
  f.card.worktree = null;
  expect(await run(depsOf(f, { land: landing(f, calls) }), f.card.id)).toEqual({ kind: "nothing", reason: "the card has no worktree" });
  expect(f.card).toMatchObject({ column: "done", mergeState: null });
  // A worktree that existed and is gone is not "nothing to merge": refused, kept in Merge.
  const gone = fixture();
  gone.card.worktree = null;
  gone.card.hadWorktree = true;
  expect(await run(depsOf(gone, { land: landing(gone, calls) }), gone.card.id)).toEqual({
    kind: "refused",
    reason: WORKTREE_GONE_REASON,
  });
  expect(gone.card).toMatchObject({ column: "merge", mergeState: "failed" });
  const g = fixture({});
  expect(await run(depsOf(g, { land: landing(g, calls) }), g.card.id)).toEqual({ kind: "nothing", reason: NOT_AHEAD_REASON });
  expect(g.card.column).toBe("done");
  expect(headOf(g.root)).toBe(g.base);
  expect(calls.map((c) => c.how)).toEqual(["nothing", "nothing"]);
});

test("Merge column: a card that is not in Merge is never merged (Done is already on main)", async () => {
  const f = fixture();
  await approve(f);
  f.card.column = "done";
  expect((await run(depsOf(f), f.card.id)).kind).toBe("skipped");
  expect(headOf(f.root)).toBe(f.base);
});

test("Merge column: boot reconcile lands a merged card still in Merge (a restart between the merge and its move)", async () => {
  const f = fixture();
  await approve(f);
  const deps = depsOf(f);
  await run(deps, f.card.id);
  expect(f.card).toMatchObject({ column: "merge", mergeState: "merged" });
  const calls: Array<{ id: string; how: string; state: MergeState | null; sha: string | null }> = [];
  f.mergedCalls.length = 0;
  await Effect.runPromise(
    reconcileAtBoot(
      {
        ...deps,
        land: landing(f, calls),
        cards: () => Effect.sync(() => [{ ...f.card, mergeQueuedAt: 1 }]),
        lastMerge: () => Effect.succeed(null),
      },
      f.card.projectId,
    ),
  );
  expect(f.card.column).toBe("done");
  expect(calls.map((c) => c.how)).toEqual(["merged"]);
  expect(f.mergedCalls).toEqual([f.card.id]);
});
