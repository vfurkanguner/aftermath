// AFT-564: a dependency whose code is merged counts as met even while its card still sits in Merge,
// and with auto-pull off the dispatcher marks such a Todo card ready (the board's "Ready, auto-pull
// is off: Start") without starting it.
//
// How this can fail (written before the test):
// - a dependency in Merge stays unmet after its branch landed on main (only Done counted);
// - a dependency in Merge whose branch has NOT landed is taken as met (Merge alone is not enough);
// - with auto-pull off, no git runs, so nothing can ever be called ready; or a ready card starts.
//
// Like phase-13-dispatcher-reachable.spec.ts: `Reachability` with REAL git against a temp repo laid
// out as Aftermath lays one out, its answers fed to `pickNext` as `dispatch()` feeds them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
// `effect` is a dependency of the server package only (ESM, not resolvable from the repo root).
import { Effect } from "../packages/server/node_modules/effect/dist/index.js";
import { type DispatchTodo, pickNext } from "../packages/server/src/kanban/dispatcher";
import { makeReachability, type ReachabilityCard, type ReachabilityWorktree } from "../packages/server/src/kanban/reachable";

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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-e2e-aft564-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  return root;
};

/** A card's worktree with one commit of its own, made from the root's HEAD as the engine makes one. */
const workedCard = (board: Board, cardId: string) => {
  git(board.root, "worktree", "add", "-q", `.aftermath/worktrees/${cardId}`, "-b", `aftermath/${cardId}`);
  board.worktrees.set(cardId, {
    cardId,
    branch: `aftermath/${cardId}`,
    baseSha: revParse(board.root, "HEAD"),
    createdAt: new Date().toISOString(),
  });
  const dir = join(board.root, ".aftermath", "worktrees", cardId);
  writeFileSync(join(dir, `${cardId}.txt`), `${cardId}\n`);
  git(dir, "add", `${cardId}.txt`);
  git(dir, "commit", "-q", "-m", cardId);
};

const tick = async (board: Board, whenOff = false) => {
  const reach = makeReachability({
    autoPull: () => Effect.sync(() => board.autoPull),
    root: () => Effect.succeed(board.root),
    cards: () => Effect.sync(() => [...board.cards.values()]),
    worktrees: () => Effect.sync(() => [...board.worktrees.values()]),
  });
  await Effect.runPromise(reach.refresh("p", { whenOff }));
  const todo: DispatchTodo[] = [...board.cards.values()]
    .filter((c) => c.column === "todo")
    .map((c) => ({ id: c.id, title: c.id.toUpperCase(), attention: null, accountId: "acc", dependsOn: c.dependsOn, overDepth: false }));
  const pick = pickNext({
    freeSlots: 3,
    nowMs: Date.now(),
    projects: [{ id: "p", autoPull: board.autoPull, lastDispatchedAt: null, todo }],
    satisfied: reach.satisfied,
    titleOf: (id) => id.toUpperCase(),
    isDone: (id) => board.cards.get(id)?.column === "done",
    accountBlock: () => null,
  });
  return { reach, pick };
};

test.describe("AFT-564: a dependency in Merge with merged code unblocks its dependent", () => {
  let board: Board;
  test.beforeEach(() => {
    board = { root: newRepo(), autoPull: true, cards: new Map(), worktrees: new Map() };
  });
  test.afterEach(() => rmSync(board.root, { recursive: true, force: true }));

  test("auto-pull on: B starts once A's branch is merged into main, though A still sits in Merge", async () => {
    board.cards.set("a", { id: "a", column: "merge", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    workedCard(board, "a");

    // In Merge but not merged yet: B waits.
    let { reach, pick } = await tick(board);
    expect(reach.satisfied("b", "a")).toBe(false);
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("b")?.kind).toBe("dependency");

    // Merged into the root's HEAD; A is still in Merge (not closed): B starts.
    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/a");
    ({ reach, pick } = await tick(board));
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(pick.start).toEqual(["b"]);
  });

  test("auto-pull off: B is marked ready (the board's Start hint) once A's code is merged, and nothing starts", async () => {
    board.autoPull = false;
    board.cards.set("a", { id: "a", column: "merge", dependsOn: [] });
    board.cards.set("b", { id: "b", column: "todo", dependsOn: ["a"] });
    board.cards.set("c", { id: "c", column: "todo", dependsOn: [] });
    workedCard(board, "a");

    let { pick } = await tick(board, true);
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("b")).toEqual({ kind: "auto-pull-off" });

    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/a");
    ({ pick } = await tick(board, true));
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("b")).toEqual({ kind: "auto-pull-off", ready: true });
    // A card with no dependencies gets no hint.
    expect(pick.waiting.get("c")).toEqual({ kind: "auto-pull-off" });
  });
});
