// Regression set for the C0 trust gates, the C1 dispatcher and the C1 unattended runs: this spec runs whole after any of them changes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
// `effect` is a dependency of the server package only (ESM, not resolvable from the repo root):
// the same file the server modules below load.
import { Effect } from "../packages/server/node_modules/effect/dist/index.js";
import { type DispatchTodo, pickNext } from "../packages/server/src/kanban/dispatcher";
import {
  makeReachability,
  type ReachabilityCard,
  type ReachabilityWorktree,
} from "../packages/server/src/kanban/reachable";

/*
 * C1 Task 2: is a dependency's code reachable from where the dependent card starts
 * (`packages/server/src/kanban/reachable.ts`, `branchState` in `packages/server/src/git/worktree.ts`).
 *
 * Not wired into the engine yet (Task 4 drives it through the app in `phase-13-dispatcher.spec.ts`),
 * so there is nothing to see in the UI. This spec runs `Reachability` with REAL git against a temp
 * repo laid out the way Aftermath lays one out (card worktrees under `.aftermath/worktrees/<slug>` on
 * `aftermath/<slug>` branches), over an in-memory board, and feeds its answers to `pickNext` — the
 * way `dispatch()` will. It proves the spec's rule: a dependency is met only when it is Done and its
 * commits are in the dependent's start point (the root's HEAD without a worktree, else its own
 * branch); a branch with no commits beyond its base is never met.
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const revParse = (cwd: string, ref: string) => execFileSync("git", ["rev-parse", ref], { cwd }).toString().trim();

interface Board {
  readonly root: string;
  autoPull: boolean;
  readonly cards: Map<string, ReachabilityCard>;
  readonly worktrees: Map<string, ReachabilityWorktree>;
}

const newRepo = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-e2e-reach-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  return root;
};

/** A card's worktree, made from the root's HEAD as the engine makes one. */
const addWorktree = (board: Board, cardId: string) => {
  const slug = cardId;
  git(board.root, "worktree", "add", "-q", `.aftermath/worktrees/${slug}`, "-b", `aftermath/${slug}`);
  board.worktrees.set(cardId, {
    cardId,
    branch: `aftermath/${slug}`,
    baseSha: revParse(board.root, "HEAD"),
    createdAt: new Date().toISOString(),
  });
};
const worktreeDir = (board: Board, cardId: string) => join(board.root, ".aftermath", "worktrees", cardId);
const commitIn = (board: Board, cardId: string, file: string) => {
  const dir = worktreeDir(board, cardId);
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", file);
};
const setColumn = (board: Board, id: string, column: ReachabilityCard["column"]) => {
  const card = board.cards.get(id);
  if (card === undefined) throw new Error(`no card ${id}`);
  board.cards.set(id, { ...card, column });
};

const reachabilityFor = (board: Board) =>
  makeReachability({
    autoPull: () => Effect.sync(() => board.autoPull),
    root: () => Effect.succeed(board.root),
    cards: () => Effect.sync(() => [...board.cards.values()]),
    worktrees: () => Effect.sync(() => [...board.worktrees.values()]),
  });

/** One dispatcher tick: refresh (git, outside any lock), then the picker over the Todo cards. */
const tick = async (board: Board, reach: ReturnType<typeof reachabilityFor>, freeSlots = 3) => {
  await Effect.runPromise(reach.refresh("p"));
  const todo: DispatchTodo[] = [...board.cards.values()]
    .filter((c) => c.column === "todo")
    .map((c) => ({ id: c.id, title: c.id.toUpperCase(), attention: null, accountId: "acc", dependsOn: c.dependsOn, overDepth: false }));
  return pickNext({
    freeSlots,
    nowMs: Date.now(),
    projects: [{ id: "p", autoPull: board.autoPull, lastDispatchedAt: null, todo }],
    satisfied: reach.satisfied,
    titleOf: (id) => id.toUpperCase(),
    isDone: (id) => board.cards.get(id)?.column === "done",
    accountBlock: () => null,
  });
};

test.describe("dispatcher: a dependency's code must be reachable from where the card starts", () => {
  let board: Board;

  test.beforeEach(() => {
    board = { root: newRepo(), autoPull: true, cards: new Map(), worktrees: new Map() };
  });
  test.afterEach(() => rmSync(board.root, { recursive: true, force: true }));

  test("a dependent without a worktree starts only once the dependency is Done, has commits, and is merged into HEAD", async () => {
    board.cards.set("a", { id: "a", column: "in_progress", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    addWorktree(board, "a");
    const reach = reachabilityFor(board);

    // A still running: B waits on A.
    let pick = await tick(board, reach);
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("b")).toEqual({ kind: "dependency", on: [{ id: "a", title: "A", done: false }] });

    // A Done but its branch has no commits beyond its base: proves nothing, B still waits.
    setColumn(board, "a", "done");
    pick = await tick(board, reach);
    expect(pick.start).toEqual([]);
    expect(reach.satisfied("b", "a")).toBe(false);

    // A has commits, but they are not in the root's HEAD (where B's worktree would branch from).
    commitIn(board, "a", "feature-a.txt");
    pick = await tick(board, reach);
    expect(pick.start).toEqual([]);
    // Done, but its code is not found where B starts: the badge says so.
    expect(pick.waiting.get("b")).toEqual({ kind: "dependency", on: [{ id: "a", title: "A", done: true }] });

    // Merged into the root's HEAD: B starts.
    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/a");
    pick = await tick(board, reach);
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(pick.start).toEqual(["b"]);
    expect(pick.waiting.has("b")).toBe(false);
  });

  test("a dependent that already has a worktree waits until its OWN branch contains the dependency", async () => {
    board.cards.set("a", { id: "a", column: "in_progress", dependsOn: [] });
    board.cards.set("c", { id: "c", column: "todo", dependsOn: ["a"] });
    board.cards.set("d", { id: "d", column: "todo", dependsOn: ["a"] });
    addWorktree(board, "a");
    // C ran before (e.g. it was sent back to Todo): its worktree predates A's merge.
    addWorktree(board, "c");
    commitIn(board, "a", "feature-a.txt");
    setColumn(board, "a", "done");
    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/a");
    const reach = reachabilityFor(board);

    // D (no worktree) branches from HEAD, which has A: it starts. C re-attaches its old branch: waits.
    let pick = await tick(board, reach);
    expect(pick.start).toEqual(["d"]);
    expect(pick.waiting.get("c")).toEqual({ kind: "dependency", on: [{ id: "a", title: "A", done: true }] });

    // C's branch takes in main: now C's start point has A's code.
    git(worktreeDir(board, "c"), "merge", "-q", "--no-edit", "main");
    pick = await tick(board, reach);
    expect(reach.satisfied("c", "a")).toBe(true);
    expect(pick.start).toContain("c");
  });

  test("a deleted (merged) dependency branch is met for a card without a worktree, not for one with", async () => {
    board.cards.set("a", { id: "a", column: "done", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    board.cards.set("c", { id: "c", column: "todo", dependsOn: ["a"] });
    addWorktree(board, "a");
    addWorktree(board, "c");
    commitIn(board, "a", "feature-a.txt");
    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/a");
    // Aftermath deletes a card branch only with `git branch -d` (merged into HEAD).
    git(board.root, "worktree", "remove", "-f", ".aftermath/worktrees/a");
    git(board.root, "branch", "-d", "aftermath/a");
    const reach = reachabilityFor(board);

    const pick = await tick(board, reach);
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(reach.satisfied("c", "a")).toBe(false);
    expect(pick.start).toEqual(["b"]);
    expect(pick.waiting.get("c")?.kind).toBe("dependency");
  });

  test("a Done dependency that never had a worktree is met; auto-pull off clears every answer", async () => {
    board.cards.set("a", { id: "a", column: "done", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    const reach = reachabilityFor(board);

    let pick = await tick(board, reach);
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(pick.start).toEqual(["b"]);

    board.autoPull = false;
    pick = await tick(board, reach);
    expect(reach.satisfied("b", "a")).toBe(false);
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("b")).toEqual({ kind: "auto-pull-off" });
  });

  // D4 follow-up: a refresh whose git call failed says so (false), so the engine does not stamp the
  // project as refreshed and retries on its next dispatch; once git answers, the card starts.
  // How it could fail: a failed git call reports success (the stale "unmet" answer is trusted until
  // something on the board changes), or the retry never turns the dependency met.
  test("a failed git call reports an incomplete refresh; the next refresh that reaches git completes it", async () => {
    board.cards.set("a", { id: "a", column: "done", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    addWorktree(board, "a");
    commitIn(board, "a", "feature-a.txt");
    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/a");
    // Git fails: the project's checkout is not where it was (moved, unmounted).
    let root = join(board.root, "moved-away");
    const reach = makeReachability({
      autoPull: () => Effect.sync(() => board.autoPull),
      root: () => Effect.sync(() => root),
      cards: () => Effect.sync(() => [...board.cards.values()]),
      worktrees: () => Effect.sync(() => [...board.worktrees.values()]),
    });

    expect(await Effect.runPromise(reach.refresh("p"))).toBe(false);
    expect(reach.satisfied("b", "a")).toBe(false);

    // Same board, git reachable again: the retry completes and B's dependency is met.
    root = board.root;
    expect(await Effect.runPromise(reach.refresh("p"))).toBe(true);
    expect(reach.satisfied("b", "a")).toBe(true);
    const pick = await tick(board, reach);
    expect(pick.start).toEqual(["b"]);

    // A refresh with nothing to ask git (no dependency waits) is complete too.
    board.cards.delete("b");
    expect(await Effect.runPromise(reach.refresh("p"))).toBe(true);
  });

  test("a chain runs in order: each card starts only after the previous one's code is merged", async () => {
    board.cards.set("a", { id: "a", column: "todo", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    board.cards.set("c", { id: "c", column: "todo", dependsOn: ["b"] });
    const reach = reachabilityFor(board);
    const order: string[] = [];

    for (let round = 0; round < 6 && order.length < 3; round++) {
      const pick = await tick(board, reach, 1);
      expect(pick.start.length).toBeLessThanOrEqual(1);
      for (const id of pick.start) {
        // Every dependency of a started card is already in the root's HEAD.
        for (const dep of board.cards.get(id)?.dependsOn ?? []) {
          execFileSync("git", ["merge-base", "--is-ancestor", board.worktrees.get(dep)?.branch ?? "HEAD", "HEAD"], {
            cwd: board.root,
          });
        }
        order.push(id);
        setColumn(board, id, "in_progress");
        addWorktree(board, id);
        commitIn(board, id, `${id}.txt`);
        setColumn(board, id, "done");
        git(board.root, "merge", "-q", "--no-ff", "--no-edit", `aftermath/${id}`);
      }
    }
    expect(order).toEqual(["a", "b", "c"]);
  });
});
