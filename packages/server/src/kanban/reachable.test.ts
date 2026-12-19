import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import type { BranchState } from "../git/worktree.js";
import { dependencySatisfied, makeReachability, type ReachabilityCard, type ReachabilitySource } from "./reachable.js";

/** C1 dispatcher Task 2: when a dependency counts as met for the card that waits on it. */

const wt = { branch: "aftermath/dep", baseSha: "a".repeat(40) };

describe("dependencySatisfied", () => {
  test("Done + reachable → true", () => {
    expect(dependencySatisfied({ column: "done", worktree: wt, state: "reachable" }, false)).toBe(true);
    expect(dependencySatisfied({ column: "done", worktree: wt, state: "reachable" }, true)).toBe(true);
  });
  test("Done + no-commits → false", () => {
    expect(dependencySatisfied({ column: "done", worktree: wt, state: "no-commits" }, false)).toBe(false);
  });
  test("Done + unreachable → false", () => {
    expect(dependencySatisfied({ column: "done", worktree: wt, state: "unreachable" }, false)).toBe(false);
  });
  test("Done + gone + dependent without worktree → true", () => {
    expect(dependencySatisfied({ column: "done", worktree: wt, state: "gone" }, false)).toBe(true);
  });
  test("Done + gone + dependent with worktree → false", () => {
    expect(dependencySatisfied({ column: "done", worktree: wt, state: "gone" }, true)).toBe(false);
  });
  test("Done + no worktree → true", () => {
    expect(dependencySatisfied({ column: "done", worktree: null, state: null }, true)).toBe(true);
  });
  test("Done + worktree whose state is unknown (git failed) → false", () => {
    expect(dependencySatisfied({ column: "done", worktree: wt, state: null }, false)).toBe(false);
  });
  test("In progress + reachable → false", () => {
    expect(dependencySatisfied({ column: "in_progress", worktree: wt, state: "reachable" }, false)).toBe(false);
  });
  // AFT-564: a dependency whose code merged while the card still sits in Merge is met.
  test("Merge + reachable (merged, not closed) → true", () => {
    expect(dependencySatisfied({ column: "merge", worktree: wt, state: "reachable" }, false)).toBe(true);
    expect(dependencySatisfied({ column: "merge", worktree: wt, state: "reachable" }, true)).toBe(true);
  });
  test("Merge + anything else (not merged yet, branch gone, no worktree, unknown) → false", () => {
    for (const state of ["unreachable", "no-commits", "gone", null] as const) {
      expect(dependencySatisfied({ column: "merge", worktree: wt, state }, false)).toBe(false);
    }
    expect(dependencySatisfied({ column: "merge", worktree: null, state: null }, false)).toBe(false);
  });
});

describe("Reachability", () => {
  const row = (cardId: string, branch: string, createdAt = "2026-12-05T00:00:00.000Z") => ({
    cardId,
    branch,
    baseSha: "b".repeat(40),
    state: "active" as const,
    createdAt,
  });

  const setup = (over: Partial<ReachabilitySource> = {}) => {
    const calls: Array<{ branch: string; into: string }> = [];
    const states = new Map<string, BranchState>([
      ["aftermath/a@HEAD", "reachable"],
      ["aftermath/a@aftermath/c", "unreachable"],
      ["aftermath/e@HEAD", "no-commits"],
    ]);
    const source: ReachabilitySource = {
      autoPull: () => Effect.succeed(true),
      root: () => Effect.succeed("/repo"),
      cards: () =>
        Effect.succeed([
          { id: "a", column: "done", dependsOn: [] },
          { id: "b", column: "todo", dependsOn: ["a", "n", "e"] },
          { id: "c", column: "todo", dependsOn: ["a"] },
          { id: "e", column: "done", dependsOn: [] },
          { id: "n", column: "done", dependsOn: [] },
          { id: "x", column: "todo", dependsOn: ["missing"] },
        ]),
      worktrees: () => Effect.succeed([row("a", "aftermath/a"), row("c", "aftermath/c"), row("e", "aftermath/e")]),
      branchState: (_root, branch, _base, into) =>
        Effect.sync(() => {
          calls.push({ branch, into });
          return states.get(`${branch}@${into}`) ?? "unreachable";
        }),
      ...over,
    };
    return { reach: makeReachability(source), calls };
  };

  test("nothing is satisfied before a refresh", () => {
    const { reach } = setup();
    expect(reach.satisfied("b", "a")).toBe(false);
  });

  test("the start point is HEAD without a worktree, else the dependent's own branch", async () => {
    const { reach, calls } = setup();
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(reach.satisfied("c", "a")).toBe(false);
    expect(calls).toContainEqual({ branch: "aftermath/a", into: "HEAD" });
    expect(calls).toContainEqual({ branch: "aftermath/a", into: "aftermath/c" });
  });

  test("Done with no worktree is met; no commits is not; a deleted dependency is not", async () => {
    const { reach } = setup();
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "n")).toBe(true);
    expect(reach.satisfied("b", "e")).toBe(false);
    expect(reach.satisfied("x", "missing")).toBe(false);
  });

  test("a git failure leaves that dependency unmet, the rest are still computed", async () => {
    const { reach } = setup({
      branchState: (_r, branch) =>
        branch === "aftermath/e" ? Effect.die("boom") : Effect.succeed<BranchState>("reachable"),
    });
    expect(await Effect.runPromise(reach.refresh("p"))).toBe(false);
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(reach.satisfied("b", "e")).toBe(false);
  });

  test("a refresh whose git calls all answered reports complete", async () => {
    const { reach } = setup();
    expect(await Effect.runPromise(reach.refresh("p"))).toBe(true);
  });

  test("a refresh replaces the project's map; auto-pull off clears it and runs no git", async () => {
    let on = true;
    let done = true;
    const { reach, calls } = setup({
      autoPull: () => Effect.sync(() => on),
      cards: () =>
        Effect.sync(() => [
          { id: "a", column: done ? ("done" as const) : ("review" as const), dependsOn: [] },
          { id: "b", column: "todo" as const, dependsOn: ["a"] },
        ]),
    });
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(true);
    done = false;
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(false);
    done = true;
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(true);
    on = false;
    const before = calls.length;
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(false);
    expect(calls.length).toBe(before);
  });

  // How it could fail: an older refresh, slow on git, lands after a newer one and brings back a
  // dependency the newer read had already seen leave Done.
  test("an older refresh that finishes last does not overwrite a newer one", async () => {
    let done = true;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered: () => void = () => {};
    const inGit = new Promise<void>((resolve) => (entered = resolve));
    const { reach } = setup({
      cards: () =>
        Effect.sync(() => [
          { id: "a", column: done ? ("done" as const) : ("review" as const), dependsOn: [] },
          { id: "b", column: "todo" as const, dependsOn: ["a"] },
        ]),
      // Only the first refresh reaches git (the second sees `a` in Review); it waits on the gate.
      branchState: () =>
        Effect.promise(() => {
          entered();
          return gate.then((): BranchState => "reachable");
        }),
    });
    const older = Effect.runPromise(reach.refresh("p"));
    await inGit;
    done = false;
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(false);
    release();
    await older;
    expect(reach.satisfied("b", "a")).toBe(false);
    // A later refresh still lands.
    done = true;
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(true);
  });

  // AFT-564: the dependency's code is on main (merged) but its card still sits in Merge.
  test("a dependency in Merge whose branch is merged unblocks its dependent; one not merged does not", async () => {
    const { reach, calls } = setup({
      cards: () =>
        Effect.succeed([
          { id: "a", column: "merge", dependsOn: [] },
          { id: "e", column: "merge", dependsOn: [] },
          { id: "b", column: "todo", dependsOn: ["a"] },
          { id: "d", column: "todo", dependsOn: ["e"] },
        ]),
      branchState: (_root, branch, _base, into) =>
        Effect.sync(() => {
          calls.push({ branch, into });
          return branch === "aftermath/a" ? "reachable" : "unreachable";
        }),
    });
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(reach.satisfied("d", "e")).toBe(false);
    expect(calls).toContainEqual({ branch: "aftermath/a", into: "HEAD" });
  });

  test("auto-pull off: a refresh `whenOff` still computes the answers (for the board's ready hint)", async () => {
    const { reach, calls } = setup({ autoPull: () => Effect.succeed(false) });
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(false);
    expect(calls).toEqual([]);
    await Effect.runPromise(reach.refresh("p", { whenOff: true }));
    expect(reach.satisfied("b", "a")).toBe(true);
  });

  test("a dependency in another column never runs git", async () => {
    const { reach, calls } = setup({
      cards: () =>
        Effect.succeed([
          { id: "a", column: "in_progress", dependsOn: [] },
          { id: "b", column: "todo", dependsOn: ["a"] },
        ]),
    });
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(false);
    expect(calls).toEqual([]);
  });

  test("a project without a root (non-git) meets Done dependencies with no worktree only", async () => {
    const { reach, calls } = setup({ root: () => Effect.succeed(null) });
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "n")).toBe(true);
    expect(reach.satisfied("b", "a")).toBe(false);
    expect(calls).toEqual([]);
  });

  test("the newest worktree row of a card is the one read", async () => {
    const { reach, calls } = setup({
      worktrees: () =>
        Effect.succeed([
          row("a", "aftermath/a-old", "2026-12-01T00:00:00.000Z"),
          row("a", "aftermath/a", "2026-12-04T00:00:00.000Z"),
        ]),
    });
    await Effect.runPromise(reach.refresh("p"));
    expect(reach.satisfied("b", "a")).toBe(true);
    expect(calls.some((c) => c.branch === "aftermath/a-old")).toBe(false);
  });
});

describe("AFT-606: goals as dependencies", () => {
  const source = (cards: ReadonlyArray<ReachabilityCard>): ReachabilitySource => ({
    autoPull: () => Effect.succeed(true),
    root: () => Effect.succeed(null),
    cards: () => Effect.succeed(cards),
    worktrees: () => Effect.succeed([]),
  });

  test("a card waiting on a goal is met only once every (non-archived) card of the goal is Done", async () => {
    const open = makeReachability(
      source([
        { id: "g1", column: "backlog", dependsOn: [], kind: "goal", parentId: null },
        { id: "a", column: "done", dependsOn: [], parentId: "g1" },
        { id: "b", column: "review", dependsOn: [], parentId: "g1" },
        { id: "w", column: "todo", dependsOn: ["g1"] },
      ]),
    );
    await Effect.runPromise(open.refresh("p"));
    expect(open.satisfied("w", "g1")).toBe(false);

    const done = makeReachability(
      source([
        { id: "g1", column: "backlog", dependsOn: [], kind: "goal", parentId: null },
        { id: "a", column: "done", dependsOn: [], parentId: "g1" },
        { id: "b", column: "backlog", dependsOn: [], parentId: "g1", attention: "cancelled" },
        { id: "w", column: "todo", dependsOn: ["g1"] },
      ]),
    );
    await Effect.runPromise(done.refresh("p"));
    expect(done.satisfied("w", "g1")).toBe(true);
  });

  test("a goal with no cards (or only archived ones) never meets it", async () => {
    const r = makeReachability(
      source([
        { id: "g1", column: "backlog", dependsOn: [], kind: "goal", parentId: null },
        { id: "w", column: "todo", dependsOn: ["g1"] },
      ]),
    );
    await Effect.runPromise(r.refresh("p"));
    expect(r.satisfied("w", "g1")).toBe(false);
  });

  test("a phase 2 goal's cards wait on its goal's list (phase 1)", async () => {
    const cards = (aColumn: "review" | "done") => [
      { id: "p1", column: "backlog" as const, dependsOn: [], kind: "goal" as const, parentId: null },
      { id: "a", column: aColumn, dependsOn: [], parentId: "p1" },
      { id: "p2", column: "backlog" as const, dependsOn: ["p1"], kind: "goal" as const, parentId: null },
      { id: "x", column: "todo" as const, dependsOn: [], parentId: "p2" },
    ];
    const waiting = makeReachability(source(cards("review")));
    await Effect.runPromise(waiting.refresh("p"));
    expect(waiting.satisfied("x", "p1")).toBe(false);
    const ready = makeReachability(source(cards("done")));
    await Effect.runPromise(ready.refresh("p"));
    expect(ready.satisfied("x", "p1")).toBe(true);
  });
});
