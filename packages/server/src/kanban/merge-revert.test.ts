import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeState } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { sandboxSkip } from "../test-support/sandbox-skip.js";
import type { RefMove, RefMoveLog } from "../git/sync.js";
import type { CheckOutcome } from "./merge-checks.js";
import {
  CARD_CHANGED_REASON,
  fixCardTitle,
  LOCAL_CHANGES_REASON,
  NOT_MERGED_REASON,
  REVERT_NEEDS_CARD,
  type RevertCard,
  type RevertDeps,
  revertMerge,
} from "./merge-queue.js";

/** C3 §3: `revertMerge` on temp repositories: a clean revert and the ones that need a card. */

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
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-revert-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Fixture {
  readonly root: string;
  readonly merged: string;
  readonly card: { -readonly [K in keyof RevertCard]: RevertCard[K] };
  readonly moves: Array<RefMove & { id: number }>;
  readonly states: Array<{ state: MergeState; reason: string | null }>;
  readonly fixCards: Array<{ title: string; body: string }>;
  readonly checkRuns: string[];
}

/**
 * A project on `main` whose card (branch `aftermath/c<n>`, adding `src/feature.ts`) was merged
 * with a merge commit (as the queue does), then a later unrelated commit landed on top.
 */
const fixture = (): Fixture => {
  n += 1;
  const root = join(dir, `p${n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "shared.txt", "one\ntwo\nthree\n");
  appendFileSync(join(root, ".git", "info", "exclude"), "/.aftermath/\n");
  const branch = `aftermath/c${n}`;
  git(root, "checkout", "-q", "-b", branch);
  commitFile(root, "src/feature.ts", "feature\n");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "-m", `Merge ${branch}: Card ${n}`, branch);
  const merged = git(root, "rev-parse", "HEAD");
  git(root, "branch", "-q", "-D", branch);
  // A later commit on top, elsewhere.
  commitFile(root, "later.txt", "later\n");
  return {
    root,
    merged,
    card: { id: `card-${n}`, projectId: `proj-${n}`, title: `Card ${n}`, column: "done", mergeState: "merged", mergedSha: merged, branch },
    moves: [],
    states: [],
    fixCards: [],
    checkRuns: [],
  };
};

const depsOf = (
  f: Fixture,
  over: Omit<Partial<RevertDeps>, "checks"> & { checks?: ReadonlyArray<string>; check?: (command: string) => CheckOutcome } = {},
): RevertDeps => {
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
  const { checks, check, ...rest } = over;
  return {
    withProject: (_p, e) => e,
    withGit: (_p, e) => e,
    root: () => Effect.succeed(f.root),
    revertCard: () => Effect.sync(() => ({ ...f.card })),
    mergeRef: () => Effect.succeed("refs/heads/main"),
    setMerge: (_id, m) =>
      Effect.sync(() => {
        f.card.mergeState = m.state;
        f.states.push({ state: m.state, reason: m.reason });
      }),
    openFixCard: (_card, fix) =>
      Effect.sync(() => {
        f.fixCards.push(fix);
        return `fix-${f.fixCards.length}`;
      }),
    checks: () => Effect.succeed(checks ?? ["true"]),
    sandbox: () => Effect.succeed(null),
    runCheck: ({ command }) =>
      Effect.sync(() => {
        f.checkRuns.push(command);
        return check === undefined ? ({ kind: "passed" } as const) : check(command);
      }),
    moves,
    changed: () => Effect.void,
    // 2026-12-10: no real `pnpm install` in a test checkout.
    refreshMain: () => Effect.succeed({ kind: "current" } as const),
    ...rest,
  };
};

const run = (deps: RevertDeps, id: string, reason = "broke the build") => Effect.runPromise(revertMerge(deps, id, reason));
const headOf = (cwd: string) => git(cwd, "rev-parse", "HEAD");

test("a clean revert with later commits on top: a revert commit on main, logged revert:<id>, card reverted, fix card in Todo", async () => {
  const f = fixture();
  const before = headOf(f.root);
  const result = await run(depsOf(f, { checks: ["test ! -e src/feature.ts"] }), f.card.id);
  expect(result.kind).toBe("reverted");
  const after = headOf(f.root);
  expect(result).toEqual({ kind: "reverted", sha: after, fixCardId: "fix-1" });
  // One commit on top of the later one, reverting the merge against its first parent.
  expect(git(f.root, "rev-list", "--parents", "-n", "1", after).split(" ").slice(1)).toEqual([before]);
  expect(git(f.root, "log", "-1", "--format=%s")).toMatch(/^Revert "Merge aftermath\/c\d+: Card \d+"$/);
  expect(git(f.root, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(existsSync(join(f.root, "src/feature.ts"))).toBe(false);
  expect(readFileSync(join(f.root, "later.txt"), "utf8")).toBe("later\n");
  expect(f.moves).toEqual([
    { id: 1, projectId: f.card.projectId, ref: "refs/heads/main", oldSha: before, newSha: after, reason: `revert:${f.card.id}` },
  ]);
  expect(f.card.mergeState).toBe("reverted");
  // The check ran on the revert commit, in the merge worktree.
  expect(f.checkRuns).toEqual(["test ! -e src/feature.ts"]);
  expect(headOf(join(f.root, ".aftermath", "merge", f.card.projectId))).toBe(after);
  expect(f.fixCards).toHaveLength(1);
  expect(f.fixCards[0]?.title).toBe(fixCardTitle(f.card.title));
  expect(f.fixCards[0]?.title).toBe(`Fix: ${f.card.title}`);
  expect(f.fixCards[0]?.body).toContain("Reason: broke the build");
  expect(f.fixCards[0]?.body).toContain(f.merged);
  expect(f.fixCards[0]?.body).toContain(f.card.branch ?? "?");
  expect(git(f.root, "status", "--porcelain")).toBe("");
});

test("a conflicting revert moves nothing: the card shows 'Revert needs a card' and a fix card to revert by hand is opened", async () => {
  const f = fixture();
  // A later commit rewrites the lines the card added: the revert no longer applies.
  commitFile(f.root, "src/feature.ts", "feature, rewritten later\n");
  const before = headOf(f.root);
  const result = await run(depsOf(f), f.card.id, "wrong approach");
  expect(result.kind).toBe("needs-card");
  expect(headOf(f.root)).toBe(before);
  expect(f.moves).toEqual([]);
  expect(f.card.mergeState).toBe("merged");
  expect(f.states.at(-1)).toEqual({ state: "merged", reason: REVERT_NEEDS_CARD });
  expect(f.fixCards).toHaveLength(1);
  expect(f.fixCards[0]?.title).toBe(`Fix: ${f.card.title}`);
  expect(f.fixCards[0]?.body).toContain(`git revert -m 1 ${f.merged}`);
  expect(f.fixCards[0]?.body).toContain("Reason: wrong approach");
  // No check ran, nothing of the revert stayed in the merge worktree, the checkout is untouched.
  expect(f.checkRuns).toEqual([]);
  const mergeDir = join(f.root, ".aftermath", "merge", f.card.projectId);
  expect(headOf(mergeDir)).toBe(before);
  expect(git(mergeDir, "status", "--porcelain")).toBe("");
  expect(git(f.root, "status", "--porcelain")).toBe("");
});

test("a revert that fails a merge check moves nothing and needs a card", async () => {
  const f = fixture();
  const before = headOf(f.root);
  const result = await run(depsOf(f, { checks: ["typecheck"], check: () => ({ kind: "failed", exitCode: 2, timedOut: false, tail: "boom" }) }), f.card.id);
  expect(result).toMatchObject({ kind: "needs-card", cause: "merge check failed: typecheck" });
  expect(headOf(f.root)).toBe(before);
  expect(f.moves).toEqual([]);
  expect(f.states.at(-1)).toEqual({ state: "merged", reason: REVERT_NEEDS_CARD });
  expect(f.fixCards).toHaveLength(1);
});

test("local edits in the checkout that overlap the revert block the ff: nothing moved or lost, needs a card", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "src/feature.ts"), "owner's local edit\n");
  const before = headOf(f.root);
  const result = await run(depsOf(f), f.card.id);
  expect(result).toMatchObject({ kind: "needs-card", cause: LOCAL_CHANGES_REASON });
  expect(headOf(f.root)).toBe(before);
  expect(readFileSync(join(f.root, "src/feature.ts"), "utf8")).toBe("owner's local edit\n");
  expect(f.moves).toEqual([]);
  expect(f.card.mergeState).toBe("merged");
  expect(f.fixCards).toHaveLength(1);
});

test("the target moved during the checks: the revert is made again on the new target", async () => {
  const f = fixture();
  let moved = false;
  const result = await run(
    depsOf(f, {
      beforeMove: () =>
        Effect.sync(() => {
          if (moved) return;
          moved = true;
          commitFile(f.root, "another.txt", "x\n");
        }),
    }),
    f.card.id,
  );
  expect(result.kind).toBe("reverted");
  expect(git(f.root, "log", "-2", "--format=%s")).toMatch(/^Revert .*\nedit another\.txt$/);
  expect(existsSync(join(f.root, "src/feature.ts"))).toBe(false);
  expect(f.moves).toHaveLength(1);
});

// Four fixture repos and four reverts through real git: past its 30 s in the merge check's full
// parallel run at load ~500 (2026-12-09). Skips there, with the marker; Review and Test run it.
const REFUSALS = "refusals change nothing: not merged, checkout on another branch, merge no longer on the target, card changed";
sandboxSkip(test, REFUSALS, "four fixture repos through real git, past 30 s on the loaded merge-check Mac")(REFUSALS, async () => {
  const notMerged = fixture();
  notMerged.card.mergeState = "queued";
  expect(await run(depsOf(notMerged), notMerged.card.id)).toEqual({ kind: "refused", reason: NOT_MERGED_REASON });

  const elsewhere = fixture();
  git(elsewhere.root, "checkout", "-q", "-b", "feature");
  expect(await run(depsOf(elsewhere), elsewhere.card.id)).toEqual({
    kind: "refused",
    reason: "the checkout is on feature, not main",
  });

  const rewritten = fixture();
  git(rewritten.root, "reset", "-q", "--hard", `${rewritten.merged}^1`);
  expect(await run(depsOf(rewritten), rewritten.card.id)).toEqual({
    kind: "refused",
    reason: "the merge is no longer on main",
  });

  const changed = fixture();
  const before = headOf(changed.root);
  const result = await run(
    depsOf(changed, { beforeMove: () => Effect.sync(() => void (changed.card.mergeState = null)) }),
    changed.card.id,
  );
  expect(result).toEqual({ kind: "refused", reason: CARD_CHANGED_REASON });
  expect(headOf(changed.root)).toBe(before);
  for (const f of [notMerged, elsewhere, rewritten, changed]) {
    expect(f.moves).toEqual([]);
    expect(f.fixCards).toEqual([]);
  }
  // Four fixture repos through real git: slow on a loaded machine, like the test below.
}, 30_000);

test("the dependency install runs before the revert's checks: a harness failure is refused, the revert's own is needs-card", async () => {
  const order: string[] = [];
  const ok = fixture();
  const done = await run(
    depsOf(ok, {
      installDeps: (spec) =>
        Effect.sync(() => {
          order.push(`install:${spec.mergePath === join(ok.root, ".aftermath", "merge", ok.card.projectId)}`);
          return { kind: "none" } as const;
        }),
      runCheck: ({ command }) => Effect.sync(() => (order.push(`check:${command}`), { kind: "passed" } as const)),
    }),
    ok.card.id,
  );
  expect(done.kind).toBe("reverted");
  expect(order).toEqual(["install:true", "check:true"]);

  const harness = fixture();
  const before = headOf(harness.root);
  const busy = await run(
    depsOf(harness, { installDeps: () => Effect.succeed({ kind: "failed", reason: "Dependency install failed: offline", blame: "harness" } as const) }),
    harness.card.id,
  );
  expect(busy).toEqual({ kind: "refused", reason: "Dependency install failed: offline" });
  expect(headOf(harness.root)).toBe(before);
  expect(harness.fixCards).toEqual([]);
  expect(harness.checkRuns).toEqual([]);

  const own = fixture();
  const stuck = await run(
    depsOf(own, { installDeps: () => Effect.succeed({ kind: "failed", reason: "lockfile out of date", blame: "card" } as const) }),
    own.card.id,
  );
  expect(stuck).toMatchObject({ kind: "needs-card", cause: "dependency install failed: lockfile out of date" });
  expect(own.states.at(-1)).toEqual({ state: "merged", reason: REVERT_NEEDS_CARD });
  expect(own.fixCards).toHaveLength(1);
  expect(own.moves).toEqual([]);
  // Three fixture repos and three reverts through real git: slow on a loaded machine (it timed
  // out at the default 5s in the merge check, 2026-12-08).
}, 30_000);

test("Merge column (2026-12-07): a reverted card leaves Done, under the same lock as its state; one that needs a card stays", async () => {
  const f = fixture();
  const parked: Array<{ id: string; state: string | null }> = [];
  const parkReverted = (id: string) =>
    Effect.sync(() => {
      parked.push({ id, state: f.card.mergeState });
      if (f.card.mergeState !== "reverted") return false;
      f.card.column = "backlog";
      return true;
    });
  const result = await run(depsOf(f, { parkReverted }), f.card.id);
  expect(result.kind).toBe("reverted");
  // Parked once the card is `reverted`, before the fix card is opened (it links the two).
  expect(parked).toEqual([{ id: f.card.id, state: "reverted" }]);
  expect(f.card.column).toBe("backlog");
  expect(f.fixCards).toHaveLength(1);

  // A revert that could not be made moves nothing: the merge is still on main, so Done is right.
  const g = fixture();
  const none: string[] = [];
  const failed = await run(
    depsOf(g, { parkReverted: (id) => Effect.sync(() => (none.push(id), false)), check: () => ({ kind: "failed", exitCode: 1, tail: "x", timedOut: false }) }),
    g.card.id,
  );
  expect(failed.kind).toBe("needs-card");
  expect(none).toEqual([]);
  expect(g.card.column).toBe("done");
});
