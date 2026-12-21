import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeState } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import type { RefMove, RefMoveLog } from "../git/sync.js";
import type { CheckOutcome } from "./merge-checks.js";
import {
  alreadyMergedLine,
  clearMergeRetryStreaks,
  closeMerged,
  DIRTY_REASON,
  MERGE_RETRY_LIMIT,
  type MergeCard,
  type MergeDeps,
  mergeOne,
  notOnBaseReason,
  retriedMergeWait,
} from "./merge-queue.js";

/*
 * AFT-561: the merge queue on a project that is not Aftermath's own: a branch merged by other
 * means, a stale base, failures retried silently forever, and a card the owner could not take out.
 */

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
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-merge-stuck-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => clearMergeRetryStreaks());

interface Fixture {
  readonly root: string;
  readonly cardPath: string;
  readonly branch: string;
  readonly card: { -readonly [K in keyof MergeCard]: MergeCard[K] } & { mergedSha: string | null };
  readonly moves: Array<RefMove & { id: number }>;
  readonly checkRuns: string[];
  readonly states: Array<{ state: MergeState; reason: string | null }>;
  readonly refused: string[];
  readonly activity: string[];
  readonly mergedCalls: string[];
  readonly events: string[];
}

/** A project on `main` and a card worktree with one commit of its own, in Merge and queued (the owner's). */
const fixture = (): Fixture => {
  n += 1;
  const root = join(dir, `p${n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "shared.txt", "one\n");
  appendFileSync(join(root, ".git", "info", "exclude"), "/.aftermath/\n");
  const base = git(root, "rev-parse", "HEAD");
  const branch = `aftermath/c${n}`;
  const cardPath = join(root, ".aftermath", "worktrees", `c${n}`);
  mkdirSync(join(root, ".aftermath", "worktrees"), { recursive: true });
  git(root, "worktree", "add", "-q", "-b", branch, cardPath, "main");
  commitFile(cardPath, "src/feature.ts", "feature\n");
  return {
    root,
    cardPath,
    branch,
    card: {
      id: `card-${n}`,
      projectId: `proj-${n}`,
      title: `Card ${n}`,
      column: "merge",
      mergeState: "queued",
      queuedBy: "owner",
      worktree: { path: cardPath, branch, baseSha: base, baseRef: "refs/heads/main" },
      mergedSha: null,
    },
    moves: [],
    checkRuns: [],
    states: [],
    refused: [],
    activity: [],
    mergedCalls: [],
    events: [],
  };
};

const depsOf = (f: Fixture, over: Partial<MergeDeps> & { check?: (command: string) => CheckOutcome } = {}): MergeDeps => {
  let nextId = 1;
  const moves: RefMoveLog = {
    record: (move) =>
      Effect.sync(() => {
        const id = nextId++;
        f.moves.push({ ...move, id });
        return id;
      }),
    discard: () => Effect.void,
    last: () => Effect.succeed(null),
    lastOnRef: () => Effect.succeed(null),
  };
  const { check, ...rest } = over;
  return {
    withProject: (_p, e) => e,
    withGit: (_p, e) => e,
    root: () => Effect.succeed(f.root),
    card: () => Effect.sync(() => ({ ...f.card })),
    approval: () => Effect.succeed(null),
    changedFiles: () => Effect.succeed(null),
    setMerge: (_id, m) =>
      Effect.sync(() => {
        f.card.mergeState = m.state;
        if (m.mergedSha !== undefined) f.card.mergedSha = m.mergedSha;
        f.states.push({ state: m.state, reason: m.reason });
      }),
    refuse: (_id, reason) =>
      Effect.sync(() => {
        f.card.mergeState = "failed";
        f.refused.push(reason);
      }),
    sendBack: () => Effect.succeed(false),
    checks: () => Effect.succeed(["true"]),
    sandbox: () => Effect.succeed(null),
    runCheck: ({ command }) =>
      Effect.sync(() => {
        f.events.push("check");
        f.checkRuns.push(command);
        return check === undefined ? ({ kind: "passed" } as const) : check(command);
      }),
    installDeps: () => Effect.succeed({ kind: "none" } as const),
    moves,
    merged: (id) => Effect.sync(() => void f.mergedCalls.push(id)),
    refreshMain: () => Effect.succeed({ kind: "current" } as const),
    changed: () => Effect.void,
    land: (_id, how) =>
      Effect.sync(() => {
        f.events.push(`land:${how}`);
        f.card.column = "done";
        // As `landMergedWrite`: an already-merged card keeps no merge state (never revertable).
        if (how === "already") f.card.mergeState = null;
        return true;
      }),
    activity: (_id, line) => Effect.sync(() => void f.activity.push(line)),
    ...rest,
  };
};

const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");

describe("AFT-561: a branch already on its base", () => {
  test("closes as merged and moves to Done without a merge attempt", async () => {
    const f = fixture();
    const cardHead = head(f.cardPath);
    // Merged by other means (a pull request, by hand): main already has the card's commit.
    git(f.root, "merge", "-q", "--no-ff", "-m", "merged by hand", f.branch);
    const mainBefore = head(f.root);
    const result = await Effect.runPromise(mergeOne(depsOf(f), f.card.id));
    expect(result).toEqual({ kind: "already-merged", sha: cardHead, base: "main" });
    // No merge attempt: no check ran, no ref moved, main is where it was.
    expect(f.checkRuns).toEqual([]);
    expect(f.moves).toEqual([]);
    expect(head(f.root)).toBe(mainBefore);
    // No merge state, no merged sha: Revert (which undoes a queue merge commit) is never offered.
    expect(f.card).toMatchObject({ column: "done", mergeState: null, mergedSha: null });
    expect(cardHead).not.toBe("");
    // AFT-581: the activity names the base commit that holds it (the merge made by hand).
    expect(f.activity).toEqual([alreadyMergedLine("main", mainBefore)]);
    // Its worktree and branch go, as after a merge.
    expect(f.mergedCalls).toEqual([f.card.id]);
  });

  test("AFT-581: a branch main fast-forwarded onto by hand (git's default merge) closes as merged, naming its commit", async () => {
    const f = fixture();
    const cardHead = head(f.cardPath);
    git(f.root, "merge", "-q", "--ff-only", f.branch);
    expect(head(f.root)).toBe(cardHead);
    const result = await Effect.runPromise(mergeOne(depsOf(f), f.card.id));
    expect(result).toEqual({ kind: "already-merged", sha: cardHead, base: "main" });
    expect(f.checkRuns).toEqual([]);
    expect(f.moves).toEqual([]);
    expect(f.card).toMatchObject({ column: "done", mergeState: null, mergedSha: null });
    expect(f.activity).toEqual([alreadyMergedLine("main", cardHead)]);
  });

  test("AFT-581: a branch merged by hand and then updated from main (main merged into it) closes as merged", async () => {
    const f = fixture();
    const cardHead = head(f.cardPath);
    git(f.root, "merge", "-q", "--no-ff", "-m", "merged by hand", f.branch);
    const handMerge = head(f.root);
    // The update from main after it: the branch's head is a merge no longer on the base.
    git(f.cardPath, "merge", "-q", "--no-ff", "-m", "Merge main into the card", handMerge);
    const updated = head(f.cardPath);
    expect(updated).not.toBe(cardHead);
    const result = await Effect.runPromise(mergeOne(depsOf(f), f.card.id));
    expect(result).toMatchObject({ kind: "already-merged", base: "main" });
    expect(f.checkRuns).toEqual([]);
    expect(f.moves).toEqual([]);
    expect(head(f.root)).toBe(handMerge);
    expect(f.card).toMatchObject({ column: "done", mergeState: null, mergedSha: null });
    expect(f.activity).toEqual([alreadyMergedLine("main", handMerge)]);
  });

  test("AFT-581: a branch whose commits were cherry-picked onto the base closes as merged too", async () => {
    const f = fixture();
    const cardHead = head(f.cardPath);
    writeFileSync(join(f.root, "unrelated.txt"), "main moved on\n");
    git(f.root, "add", "unrelated.txt");
    git(f.root, "commit", "-q", "-m", "unrelated work on main");
    git(f.root, "cherry-pick", f.branch);
    const mainBefore = head(f.root);
    const result = await Effect.runPromise(mergeOne(depsOf(f), f.card.id));
    expect(result).toEqual({ kind: "already-merged", sha: cardHead, base: "main" });
    expect(f.checkRuns).toEqual([]);
    expect(f.moves).toEqual([]);
    expect(head(f.root)).toBe(mainBefore);
    expect(f.card).toMatchObject({ column: "done", mergeState: null, mergedSha: null });
    expect(f.activity).toEqual([alreadyMergedLine("main", mainBefore)]);
  });

  test("a branch merged upstream is seen once the base is fetched (the sync runs first)", async () => {
    const f = fixture();
    const cardHead = head(f.cardPath);
    // The fetch and fast-forward bring in the upstream merge of the card's branch.
    const syncBase = () =>
      Effect.sync(() => {
        f.events.push("sync");
        git(f.root, "merge", "-q", "--no-ff", "-m", "merged upstream", f.branch);
      });
    const result = await Effect.runPromise(mergeOne(depsOf(f, { syncBase }), f.card.id));
    expect(result).toMatchObject({ kind: "already-merged", sha: cardHead });
    expect(f.events).toEqual(["sync", "land:already"]);
    expect(f.moves).toEqual([]);
  });

  test("AFT-572: a dirty worktree whose commits are already on base is refused with DIRTY_REASON, never orphaned in Done", async () => {
    const f = fixture();
    git(f.root, "merge", "-q", "--no-ff", "-m", "merged by hand", f.branch);
    writeFileSync(join(f.cardPath, "uncommitted.txt"), "wip\n");
    const merged = await Effect.runPromise(mergeOne(depsOf(f), f.card.id));
    expect(merged).toEqual({ kind: "refused", reason: DIRTY_REASON });
    expect(f.card.column).toBe("merge");
    expect(f.mergedCalls).toEqual([]);
    const closed = await Effect.runPromise(closeMerged(depsOf(f), f.card.id));
    expect(closed).toEqual({ kind: "refused", reason: DIRTY_REASON });
    expect(f.card.column).toBe("merge");
    expect(f.mergedCalls).toEqual([]);
  });
});

describe("AFT-561: the base is fetched before every merge attempt", () => {
  test("the merge is made on the base as the sync left it, never the stale one", async () => {
    const f = fixture();
    const stale = head(f.root);
    let fetched = "";
    const syncBase = () =>
      Effect.sync(() => {
        f.events.push("sync");
        // The fetch brought in another commit and the base fast-forwarded to it.
        fetched = commitFile(f.root, "other.txt", "upstream\n");
      });
    const result = await Effect.runPromise(mergeOne(depsOf(f, { syncBase }), f.card.id));
    expect(result.kind).toBe("merged");
    expect(f.events[0]).toBe("sync");
    expect(fetched).not.toBe(stale);
    // The merge commit's first parent is the fetched base, and the move went from it.
    expect(git(f.root, "rev-parse", "HEAD^1")).toBe(fetched);
    expect(f.moves[0]?.oldSha).toBe(fetched);
  });
});

describe("AFT-561: failed merges no longer retry silently", () => {
  const network: CheckOutcome = { kind: "failed", exitCode: 1, tail: "Error: getaddrinfo ENOTFOUND registry.npmjs.org", timedOut: false };

  test(`a network failure waits, then after ${MERGE_RETRY_LIMIT} attempts needs the owner with the last error`, async () => {
    const f = fixture();
    const deps = depsOf(f, { check: () => network });
    for (let i = 1; i < MERGE_RETRY_LIMIT; i += 1) {
      const waiting = await Effect.runPromise(mergeOne(deps, f.card.id));
      expect(waiting.kind).toBe("waiting");
      expect(f.card.mergeState).toBe("waiting");
      expect(f.refused).toEqual([]);
    }
    const last = await Effect.runPromise(mergeOne(deps, f.card.id));
    expect(last.kind).toBe("failed");
    // `failed` in Merge is what "Needs you" flags (with Merge again).
    expect(f.card.mergeState).toBe("failed");
    expect(f.refused).toHaveLength(1);
    expect(f.refused[0]).toContain(`${MERGE_RETRY_LIMIT} merge attempts failed`);
    expect(f.refused[0]).toContain("ENOTFOUND");
    expect(f.refused[0]).toContain("press Merge again");
  });

  test("a wait that is not a retried failure ends the streak", async () => {
    const f = fixture();
    let fail = true;
    const deps = depsOf(f, { check: () => (fail ? network : { kind: "passed" }) });
    for (let i = 1; i < MERGE_RETRY_LIMIT; i += 1) expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("waiting");
    fail = false;
    expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("merged");
    expect(f.refused).toEqual([]);
  });

  test("AFT-572: re-entering Merge with a new mergeQueuedAt resets the retry streak", async () => {
    const f = fixture();
    let queuedAt = 1_000;
    const deps = depsOf(f, {
      card: () => Effect.sync(() => ({ ...f.card, mergeQueuedAt: queuedAt })),
      check: () => network,
    });
    for (let i = 1; i < MERGE_RETRY_LIMIT; i += 1) expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("waiting");
    // Card left Merge and was re-enqueued later: fresh streak, not stopped immediately.
    queuedAt = 9_999;
    expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("waiting");
    expect(f.refused).toEqual([]);
  });

  test("which waits count: git and network failures, not the card's own run or a red-main hold", () => {
    expect(retriedMergeWait("git is busy in the checkout")).toBe(true);
    expect(retriedMergeWait("git failed (merge-tree)")).toBe(true);
    expect(retriedMergeWait("git failed (merge into the card): index.lock exists")).toBe(true);
    expect(retriedMergeWait("true: the network failed (ETIMEDOUT)")).toBe(true);
    expect(retriedMergeWait("a run of the card is live")).toBe(false);
    expect(retriedMergeWait("Main is red at abcdef123456 (x fails on main too): waiting for main to go green")).toBe(false);
    expect(retriedMergeWait("local changes in the checkout")).toBe(false);
  });
});

describe("AFT-561: Mark merged and close", () => {
  test("refused, saying what to do, while the branch is not on the base", async () => {
    const f = fixture();
    f.card.mergeState = "waiting";
    const result = await Effect.runPromise(closeMerged(depsOf(f), f.card.id));
    expect(result).toEqual({ kind: "refused", reason: notOnBaseReason("main") });
    expect(f.card.column).toBe("merge");
    expect(f.mergedCalls).toEqual([]);
  });

  test("closes a card whose branch is on the base: merged, in Done, cleaned up", async () => {
    const f = fixture();
    f.card.mergeState = "failed";
    const cardHead = head(f.cardPath);
    git(f.root, "merge", "-q", "--no-ff", "-m", "merged by hand", f.branch);
    const result = await Effect.runPromise(closeMerged(depsOf(f), f.card.id));
    expect(result).toEqual({ kind: "closed", base: "main" });
    // No merge state, no merged sha: Revert (which undoes a queue merge commit) is never offered.
    expect(f.card).toMatchObject({ column: "done", mergeState: null, mergedSha: null });
    expect(cardHead).not.toBe("");
    expect(f.mergedCalls).toEqual([f.card.id]);
    expect(f.moves).toEqual([]);
  });
});

describe("AFT-610: a merge check gets the project's vars and secrets (the harness's run, not an agent's env)", () => {
  test("the project env reaches every check, under the harness's own keys", async () => {
    const f = fixture();
    const envs: Array<Readonly<Record<string, string>> | undefined> = [];
    const asked: string[] = [];
    const deps = depsOf(f, {
      projectEnv: (projectId) =>
        Effect.sync(() => {
          asked.push(projectId);
          return { env: { STRIPE_API_KEY: "sk-test-secret", LOG_LEVEL: "debug" }, secretValues: ["sk-test-secret"] };
        }),
      runCheck: ({ command, env }) =>
        Effect.sync(() => {
          f.checkRuns.push(command);
          envs.push(env);
          return { kind: "passed" } as const;
        }),
    });
    expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("merged");
    expect(asked).toEqual([f.card.projectId]);
    expect(envs).toHaveLength(1);
    expect(envs[0]).toMatchObject({ STRIPE_API_KEY: "sk-test-secret", LOG_LEVEL: "debug" });
  });

  test("a failed check's output is masked of the secrets before it reaches the card's note", async () => {
    const f = fixture();
    const notes: string[] = [];
    let calls = 0;
    const deps = depsOf(f, {
      projectEnv: () => Effect.succeed({ env: { DATABASE_URL: "postgres://app:hunter22@db/app" }, secretValues: ["postgres://app:hunter22@db/app"] }),
      // The card's tree fails; main alone (the steward's red-main look) passes.
      runCheck: ({ cwd }) =>
        Effect.succeed(cwd.startsWith(f.cardPath) || calls++ === 0 ? {
          kind: "failed",
          exitCode: 1,
          timedOut: false,
          tail: "AssertionError: expected the config to read postgres://app:hunter22@db/app\n Tests  1 failed | 2 passed (3)",
        } as CheckOutcome : ({ kind: "passed" } as CheckOutcome)),
      sendBack: (_id, back) =>
        Effect.sync(() => {
          if (back.kind === "check-failed") notes.push(back.note);
          return true;
        }),
    });
    expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("check-failed");
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toContain("hunter22");
    expect(notes[0]).toContain("expected the config to read");
  });

  test("main's red-look runs the check with the project env too: a check needing a secret never blames main", async () => {
    const f = fixture();
    const notes: string[] = [];
    let treeRuns = 0;
    const deps = depsOf(f, {
      projectEnv: () => Effect.succeed({ env: { STRIPE_API_KEY: "sk-test-secret" }, secretValues: ["sk-test-secret"] }),
      // Without the secret any tree fails; with it, only the card's tree (the first run: its own
      // broken test). main's red-look is the second run.
      runCheck: ({ env }) =>
        Effect.succeed(
          env?.STRIPE_API_KEY !== "sk-test-secret"
            ? ({ kind: "failed", exitCode: 1, timedOut: false, tail: "AssertionError: STRIPE_API_KEY missing\n Tests  1 failed (1)" } as CheckOutcome)
            : treeRuns++ === 0
              ? ({ kind: "failed", exitCode: 1, timedOut: false, tail: "AssertionError: refunds broke\n Tests  1 failed | 2 passed (3)" } as CheckOutcome)
              : ({ kind: "passed" } as CheckOutcome),
        ),
      sendBack: (_id, back) =>
        Effect.sync(() => {
          if (back.kind === "check-failed") notes.push(back.note);
          return true;
        }),
    });
    expect((await Effect.runPromise(mergeOne(deps, f.card.id))).kind).toBe("check-failed");
    expect(notes[0]).toContain("refunds broke");
  });
});

