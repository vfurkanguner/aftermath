// Regression set for the C0 trust gates, the C1 dispatcher and the C1 unattended runs: this spec runs whole after any of them changes.
import { expect, test } from "@playwright/test";
import { type DispatchInput, type DispatchProject, type DispatchTodo, pickNext } from "../packages/server/src/kanban/dispatcher";

/*
 * C1 Task 3: the dispatcher's pure picker (`packages/server/src/kanban/dispatcher.ts`).
 *
 * The picker is not wired into the engine yet (Task 4 adds `dispatch()` and drives it through the
 * app in `phase-13-dispatcher.spec.ts`), so there is nothing to see in the UI. This spec plays the
 * dispatcher's loop over a small in-memory board instead: every tick it calls `pickNext`, moves the
 * picks to In progress, and the scenario then finishes cards — the way the engine will. It proves the
 * whole-board promises from the spec: a board of Todo cards with dependencies runs to the end with
 * no drag, never exceeds `maxRunning`, never starts a card before its dependencies are satisfied,
 * and every waiting card says why.
 */

type Column = "todo" | "in_progress" | "done";

interface SimCard {
  readonly id: string;
  readonly projectId: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly accountId?: string;
  readonly overDepth?: boolean;
  readonly attention?: DispatchTodo["attention"];
}

interface Sim {
  readonly maxRunning: number;
  readonly autoPull: Record<string, boolean>;
  readonly column: Map<string, Column>;
  readonly lastDispatchedAt: Map<string, number | null>;
  readonly started: string[];
  nowMs: number;
}

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

const newSim = (cards: ReadonlyArray<SimCard>, maxRunning: number, autoPull: Record<string, boolean>): Sim => ({
  maxRunning,
  autoPull,
  column: new Map(cards.map((c) => [c.id, "todo" as Column])),
  lastDispatchedAt: new Map(Object.keys(autoPull).map((p) => [p, null])),
  started: [],
  nowMs: NOW,
});

const inputFor = (
  sim: Sim,
  cards: ReadonlyArray<SimCard>,
  accountBlock: DispatchInput["accountBlock"] = () => null,
): DispatchInput => {
  const running = cards.filter((c) => sim.column.get(c.id) === "in_progress").length;
  const projects: DispatchProject[] = Object.keys(sim.autoPull).map((id) => ({
    id,
    autoPull: sim.autoPull[id] ?? false,
    lastDispatchedAt: sim.lastDispatchedAt.get(id) ?? null,
    todo: cards
      .filter((c) => c.projectId === id && sim.column.get(c.id) === "todo")
      .map((c) => ({
        id: c.id,
        title: `Card ${c.id}`,
        attention: c.attention ?? null,
        accountId: c.accountId ?? "acc-1",
        dependsOn: c.dependsOn,
        overDepth: c.overDepth ?? false,
      })),
  }));
  return {
    freeSlots: sim.maxRunning - running,
    nowMs: sim.nowMs,
    projects,
    // Non-git projects: a dependency is satisfied once it is Done.
    satisfied: (_cardId, depId) => sim.column.get(depId) === "done",
    titleOf: (id) => `Card ${id}`,
    isDone: (id) => sim.column.get(id) === "done",
    accountBlock,
  };
};

/** One dispatcher tick: pick, then start the picks (bottom of In progress). */
const tick = (sim: Sim, cards: ReadonlyArray<SimCard>, accountBlock?: DispatchInput["accountBlock"]) => {
  const pick = pickNext(inputFor(sim, cards, accountBlock));
  // The engine starts the picks one after the other, so later picks carry a later timestamp.
  pick.start.forEach((id, i) => {
    expect(sim.column.get(id), `${id} is started from Todo`).toBe("todo");
    sim.column.set(id, "in_progress");
    sim.started.push(id);
    const card = cards.find((c) => c.id === id);
    if (card !== undefined) sim.lastDispatchedAt.set(card.projectId, sim.nowMs + i);
  });
  const running = [...sim.column.values()].filter((c) => c === "in_progress").length;
  expect(running, "never more than maxRunning in progress").toBeLessThanOrEqual(sim.maxRunning);
  sim.nowMs += 1_000;
  return pick;
};

test.describe("C1 dispatcher picker", () => {
  test("a chain of dependent Todo cards runs to the end with no drag, one slot at a time", () => {
    const cards: SimCard[] = [
      { id: "B", projectId: "p", dependsOn: ["A"] },
      { id: "A", projectId: "p", dependsOn: [] },
      { id: "C", projectId: "p", dependsOn: ["A", "B"] },
    ];
    const sim = newSim(cards, 1, { p: true });

    const first = tick(sim, cards);
    expect(first.start).toEqual(["A"]);
    expect(first.waiting.get("B")).toEqual({ kind: "dependency", on: [{ id: "A", title: "Card A", done: false }] });
    expect(first.waiting.get("C")).toEqual({
      kind: "dependency",
      on: [
        { id: "A", title: "Card A", done: false },
        { id: "B", title: "Card B", done: false },
      ],
    });

    // A slot is busy: nothing more starts, and the waiting reasons stay.
    const busy = tick(sim, cards);
    expect(busy.start).toEqual([]);
    expect(busy.waiting.get("B")?.kind).toBe("dependency");

    sim.column.set("A", "done");
    const second = tick(sim, cards);
    expect(second.start).toEqual(["B"]);
    expect(second.waiting.get("C")).toEqual({ kind: "dependency", on: [{ id: "B", title: "Card B", done: false }] });

    sim.column.set("B", "done");
    expect(tick(sim, cards).start).toEqual(["C"]);
    sim.column.set("C", "done");

    expect(sim.started).toEqual(["A", "B", "C"]);
    const last = tick(sim, cards);
    expect(last.start).toEqual([]);
    expect(last.waiting.size).toBe(0);
  });

  test("auto-pull off: nothing moves and every Todo card says so; turning it on starts work", () => {
    const cards: SimCard[] = [
      { id: "A", projectId: "p", dependsOn: [] },
      { id: "B", projectId: "p", dependsOn: [] },
    ];
    const sim = newSim(cards, 3, { p: false });
    const off = tick(sim, cards);
    expect(off.start).toEqual([]);
    expect([...off.waiting.values()]).toEqual([{ kind: "auto-pull-off" }, { kind: "auto-pull-off" }]);

    sim.autoPull.p = true;
    expect(tick(sim, cards).start).toEqual(["A", "B"]);
  });

  test("two projects share the slots by turns, longest-idle first, and never exceed maxRunning", () => {
    const cards: SimCard[] = [
      ...["x1", "x2", "x3"].map((id) => ({ id, projectId: "x", dependsOn: [] })),
      ...["y1", "y2", "y3"].map((id) => ({ id, projectId: "y", dependsOn: [] })),
    ];
    const sim = newSim(cards, 2, { x: true, y: true });
    sim.lastDispatchedAt.set("x", NOW - 1_000);
    sim.lastDispatchedAt.set("y", NOW - 60_000);

    expect(tick(sim, cards).start).toEqual(["y1", "x1"]);
    // Finish one card per tick; the freed slot goes to whichever project waited longest.
    for (const done of ["y1", "x1", "y2", "x2"]) {
      sim.column.set(done, "done");
      tick(sim, cards);
    }
    expect(sim.started).toEqual(["y1", "x1", "y2", "x2", "y3", "x3"]);
  });

  test("blocked cards never start and each one says why; the rest of the board keeps moving", () => {
    const cards: SimCard[] = [
      { id: "failed", projectId: "p", dependsOn: [], attention: "failed" },
      { id: "deep", projectId: "p", dependsOn: [], overDepth: true },
      { id: "logged-out", projectId: "p", dependsOn: [], accountId: "acc-out" },
      { id: "limited", projectId: "p", dependsOn: [], accountId: "acc-limited" },
      { id: "free", projectId: "p", dependsOn: [] },
    ];
    const resetsAt = "2026-12-05T12:00:05.000Z";
    const accountBlock: DispatchInput["accountBlock"] = (acc) =>
      acc === "acc-out" ? { kind: "login" } : acc === "acc-limited" ? { kind: "rate-limit", resetsAt } : null;
    const sim = newSim(cards, 5, { p: true });

    const pick = tick(sim, cards, accountBlock);
    expect(pick.start).toEqual(["free"]);
    expect(Object.fromEntries(pick.waiting)).toEqual({
      failed: { kind: "attention" },
      deep: { kind: "depth" },
      "logged-out": { kind: "login" },
      limited: { kind: "rate-limit", resetsAt },
    });

    // Ticks pass the rate limit's reset time: that card starts; the others stay put.
    for (let i = 0; i < 5; i++) tick(sim, cards, accountBlock);
    expect(sim.started).toEqual(["free", "limited"]);
    expect(sim.column.get("failed")).toBe("todo");
    expect(sim.column.get("deep")).toBe("todo");
    expect(sim.column.get("logged-out")).toBe("todo");
  });

  test("an agent flooding Todo past the run depth starts none of its cards", () => {
    const cards: SimCard[] = Array.from({ length: 12 }, (_, i) => ({
      id: `agent-${i}`,
      projectId: "p",
      dependsOn: [],
      overDepth: true,
    }));
    const sim = newSim(cards, 5, { p: true });
    for (let i = 0; i < 3; i++) {
      const pick = tick(sim, cards);
      expect(pick.start).toEqual([]);
      expect([...pick.waiting.values()].every((w) => w.kind === "depth")).toBe(true);
      expect(pick.waiting.size).toBe(12);
    }
    expect(sim.started).toEqual([]);
  });
});
