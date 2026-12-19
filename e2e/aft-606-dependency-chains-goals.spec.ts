// AFT-606: dependency chains and goals never stop silently.
// - A goal-less follow-up in To do that an open card waits on is pulled like an ordinary card, so
//   the chain behind it moves (broworks: it stopped with nothing running and no badge).
// - A card may depend on a goal (met once every card of the goal is Done and its code merged), and
//   a phase 2 goal may depend on phase 1: its cards wait until phase 1 is done.
// - A harness card is never opened twice for one subject: an open card on it tracks it instead, but
//   never a card being worked on, nor the failing card itself.
//
// How this can fail (written before the test):
// - the dispatcher skips a waited-on follow-up ("the weekly batch collects it"), so nothing starts;
// - a goal dependency counts as met while one of its cards is still open, or before its code lands;
// - a phase 2 goal's cards start before phase 1 is done (the goal's own list ignored);
// - a loop through goals is accepted, or a dependency on a goal is refused outright;
// - the harness opens a duplicate, or writes into a card an agent is working on.
//
// Like aft-564-merged-dependency.spec.ts: `Reachability` with REAL git against a temp repo laid out
// as Aftermath lays one out, the Todo list built as `dispatch()` builds it, fed to `pickNext`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
// `effect` is a dependency of the server package only (ESM, not resolvable from the repo root).
import { Effect } from "../packages/server/node_modules/effect/dist/index.js";
import { checkDependsOn } from "../packages/server/src/kanban/dependencies";
import { autoPullable, type DispatchTodo, pickNext, todoWaitingFor, waitedOnIds } from "../packages/server/src/kanban/dispatcher";
import { effectiveDependsOn } from "../packages/server/src/kanban/goals";
import { sameSubjectCard } from "../packages/server/src/kanban/harness-failures";
import { makeReachability, type ReachabilityCard, type ReachabilityWorktree } from "../packages/server/src/kanban/reachable";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const revParse = (cwd: string, ref: string) => execFileSync("git", ["rev-parse", ref], { cwd }).toString().trim();

type Card = ReachabilityCard & { readonly title: string; readonly attention: string | null };

interface Board {
  readonly root: string;
  readonly cards: Map<string, Card>;
  readonly worktrees: Map<string, ReachabilityWorktree>;
}

const newRepo = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-e2e-aft606-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  return root;
};

const put = (board: Board, c: Partial<Card> & { readonly id: string }) =>
  board.cards.set(c.id, {
    column: "todo",
    dependsOn: [],
    kind: null,
    parentId: null,
    attention: null,
    title: c.id.toUpperCase(),
    ...board.cards.get(c.id),
    ...c,
  });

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

/** The card's work lands on main and it closes (Done). */
const land = (board: Board, cardId: string) => {
  git(board.root, "merge", "-q", "--no-ff", "--no-edit", `aftermath/${cardId}`);
  put(board, { id: cardId, column: "done" });
};

/** One dispatcher pass, as `dispatchPick` does it: effective lists, waited-on follow-ups, then the picker. */
const tick = async (board: Board) => {
  const reach = makeReachability({
    autoPull: () => Effect.succeed(true),
    root: () => Effect.succeed(board.root),
    cards: () => Effect.sync(() => [...board.cards.values()]),
    worktrees: () => Effect.sync(() => [...board.worktrees.values()]),
  });
  await Effect.runPromise(reach.refresh("p"));
  const listed = [...board.cards.values()];
  const cards = listed.map((c) => ({ ...c, dependsOn: effectiveDependsOn(c, (id) => board.cards.get(id)) }));
  const wanted = waitedOnIds(cards);
  const todo: DispatchTodo[] = cards
    .filter((c) => autoPullable(c, wanted.has(c.id)))
    .map((c) => ({ id: c.id, title: c.title, attention: null, accountId: "acc", dependsOn: c.dependsOn, overDepth: false }));
  const pick = pickNext({
    freeSlots: 5,
    nowMs: Date.now(),
    projects: [{ id: "p", autoPull: true, lastDispatchedAt: null, todo }],
    satisfied: reach.satisfied,
    titleOf: (id) => board.cards.get(id)?.title ?? id,
    isDone: (id) => board.cards.get(id)?.column === "done",
    accountBlock: () => null,
  });
  // What the board shows on each To do card ("why it waits").
  const shown = (id: string) => todoWaitingFor(board.cards.get(id)!, true, () => pick.waiting.get(id) ?? null, wanted.has(id));
  return { reach, pick, shown };
};

test.describe("AFT-606: a follow-up an open card waits on is pulled", () => {
  let board: Board;
  test.beforeEach(() => {
    board = { root: newRepo(), cards: new Map(), worktrees: new Map() };
  });
  test.afterEach(() => rmSync(board.root, { recursive: true, force: true }));

  test("the chain moves: the waited-on follow-up starts, then its dependent once its code lands", async () => {
    put(board, { id: "fu", kind: "follow-up", title: "Follow-up: review findings" });
    put(board, { id: "main", dependsOn: ["fu"], title: "Main chain" });
    // A follow-up nobody waits on stays for the weekly batch.
    put(board, { id: "loose", kind: "follow-up", title: "Loose follow-up" });

    let { pick, shown } = await tick(board);
    expect(pick.start).toEqual(["fu"]);
    expect(shown("fu")).toBeNull();
    expect(shown("loose")).toEqual({ kind: "follow-up" });
    expect(pick.waiting.get("main")).toEqual({ kind: "dependency", on: [{ id: "fu", title: "Follow-up: review findings", done: false }] });

    // The follow-up ran and merged: the main chain starts.
    workedCard(board, "fu");
    land(board, "fu");
    ({ pick } = await tick(board));
    expect(pick.start).toEqual(["main"]);
    expect(pick.start).not.toContain("loose");
  });

  test("a follow-up waited on only by Done or archived cards is not pulled", async () => {
    put(board, { id: "fu", kind: "follow-up" });
    put(board, { id: "old", column: "done", dependsOn: ["fu"] });
    put(board, { id: "gone", column: "backlog", attention: "cancelled", dependsOn: ["fu"] });
    const { pick, shown } = await tick(board);
    expect(pick.start).toEqual([]);
    expect(shown("fu")).toEqual({ kind: "follow-up" });
  });
});

test.describe("AFT-606: goals can be depended on; a phase 2 goal waits on phase 1", () => {
  let board: Board;
  test.beforeEach(() => {
    board = { root: newRepo(), cards: new Map(), worktrees: new Map() };
  });
  test.afterEach(() => rmSync(board.root, { recursive: true, force: true }));

  test("a card waiting on a goal starts only once every card of the goal is Done with its code on main", async () => {
    put(board, { id: "g1", kind: "goal", column: "backlog", title: "Phase 1" });
    put(board, { id: "a", parentId: "g1", column: "in_progress" });
    put(board, { id: "b", parentId: "g1", column: "in_progress" });
    put(board, { id: "w", dependsOn: ["g1"], title: "Waits on phase 1" });
    workedCard(board, "a");
    workedCard(board, "b");

    let { reach, pick } = await tick(board);
    expect(reach.satisfied("w", "g1")).toBe(false);
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("w")?.kind).toBe("dependency");

    // One card of the goal landed: still waiting.
    land(board, "a");
    ({ reach, pick } = await tick(board));
    expect(reach.satisfied("w", "g1")).toBe(false);
    expect(pick.start).toEqual([]);

    // B is Done but its code is not on main: still waiting (Done alone is not enough).
    put(board, { id: "b", column: "done" });
    ({ reach } = await tick(board));
    expect(reach.satisfied("w", "g1")).toBe(false);

    git(board.root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/b");
    ({ reach, pick } = await tick(board));
    expect(reach.satisfied("w", "g1")).toBe(true);
    expect(pick.start).toEqual(["w"]);
  });

  test("a phase 2 goal's cards wait on phase 1 (the goal's own list), then start", async () => {
    put(board, { id: "p1", kind: "goal", column: "backlog", title: "Phase 1" });
    put(board, { id: "a", parentId: "p1", column: "in_progress" });
    put(board, { id: "p2", kind: "goal", column: "backlog", title: "Phase 2", dependsOn: ["p1"] });
    put(board, { id: "x", parentId: "p2", title: "Phase 2 card X" });
    put(board, { id: "y", parentId: "p2", dependsOn: ["x"], title: "Phase 2 card Y" });
    workedCard(board, "a");

    let { pick } = await tick(board);
    expect(pick.start).toEqual([]);
    expect(pick.waiting.get("x")).toEqual({ kind: "dependency", on: [{ id: "p1", title: "Phase 1", done: false }] });

    land(board, "a");
    ({ pick } = await tick(board));
    // X starts; Y still waits on X (its own sibling dependency).
    expect(pick.start).toEqual(["x"]);
    expect(pick.waiting.get("y")?.kind).toBe("dependency");
  });

  test("the dependency rules: another goal is allowed, one's own goal and loops through goals are refused", () => {
    const cards = [
      { id: "p1", title: "Phase 1", dependsOn: [] as string[], kind: "goal" as const, parentId: null },
      { id: "p2", title: "Phase 2", dependsOn: ["p1"], kind: "goal" as const, parentId: null },
      { id: "a", title: "A", dependsOn: [] as string[], kind: null, parentId: "p1" },
      { id: "x", title: "X", dependsOn: [] as string[], kind: null, parentId: "p2" },
      { id: "free", title: "Free", dependsOn: [] as string[], kind: null, parentId: null },
    ];
    expect(checkDependsOn({ cardId: "free", ids: ["p2"], cards })).toBeNull();
    expect(checkDependsOn({ cardId: "x", ids: ["p1"], cards })).toBeNull();
    expect(checkDependsOn({ cardId: "a", ids: ["p1"], cards })).toContain("its own goal");
    expect(checkDependsOn({ cardId: "p1", ids: ["free"], cards })).toContain("waits only on other goals");
    // Phase 1's card waiting on phase 2, which waits on phase 1: a loop.
    expect(checkDependsOn({ cardId: "a", ids: ["p2"], cards })).toContain("loop");
    expect(checkDependsOn({ cardId: "p1", ids: ["p2"], cards })).toContain("loop");
  });
});

test.describe("AFT-606: a harness card is never opened twice for one subject", () => {
  const base = { attention: null, kind: null, threadId: null };
  const harnessTitle = "Harness: agents report the network failed";
  const subject = "the network failed";

  test("an owner card waiting on the same subject tracks it; a busy card, the reporter, Done or unrelated cards never do", () => {
    const cards = [
      { ...base, id: "done", title: "The network failed during installs", column: "done" },
      { ...base, id: "busy", title: "Show a banner when the network failed", column: "in_progress", threadId: "t1" },
      { ...base, id: "ran", title: "Network failed in CI", column: "todo", threadId: "t2" },
      { ...base, id: "other", title: "Make the network page faster", column: "todo" },
      { ...base, id: "reporter", title: "Fix network failed errors", column: "in_progress" },
      { ...base, id: "owner", title: "Network failed inside card sandboxes", column: "backlog" },
    ];
    expect(sameSubjectCard(cards, harnessTitle, subject, "reporter")).toEqual({ card: cards[5], match: "similar" });
    // Without the waiting owner card: nothing matches, so the harness opens its own card.
    expect(sameSubjectCard(cards.slice(0, 5), harnessTitle, subject, "reporter")).toBeUndefined();
  });

  test("the open harness card itself (its exact title) gets the next report, whatever its column", () => {
    const cards = [
      { ...base, id: "h", title: harnessTitle, column: "in_progress", threadId: "t" },
      { ...base, id: "owner", title: "Network failed inside card sandboxes", column: "backlog" },
    ];
    expect(sameSubjectCard(cards, harnessTitle, subject, "reporter")).toEqual({ card: cards[0], match: "exact" });
  });
});
