import { describe, expect, test } from "vite-plus/test";
import {
  autoPullable,
  type DispatchInput,
  dispatchCaller,
  nonOwnerAuthorOf,
  pickNext,
  pickPriority,
  REFRESH_MIN_INTERVAL_MS,
  reachabilityKey,
  refreshDue,
  type StartCheck,
  startStillAllowed,
  todoWaitingFor,
  UNKNOWN_NON_OWNER,
  waitedOnIds,
} from "./dispatcher.js";

describe("todoWaitingFor (a Todo card's 'why it waits')", () => {
  const live = () => ({ kind: "login" }) as const;
  test("a follow-up card in To do says it is collected weekly, auto-pull on or off", () => {
    expect(todoWaitingFor({ column: "todo", kind: "follow-up" }, true, live)).toEqual({ kind: "follow-up" });
    expect(todoWaitingFor({ column: "todo", kind: "follow-up" }, false, live)).toEqual({ kind: "follow-up" });
  });
  test("other cards: the picker's answer, auto-pull off, or nothing outside To do", () => {
    expect(todoWaitingFor({ column: "todo", kind: "follow-up-batch" }, true, live)).toEqual({ kind: "login" });
    expect(todoWaitingFor({ column: "todo", kind: null }, false, live)).toEqual({ kind: "auto-pull-off" });
    expect(todoWaitingFor({ column: "backlog", kind: "follow-up" }, true, live)).toBeNull();
  });
  // AFT-564: the pass's "ready while auto-pull is off" reaches the board; any other stale answer does not.
  test("auto-pull off: the last pass's ready answer is kept, anything else is plain auto-pull-off", () => {
    const ready = () => ({ kind: "auto-pull-off", ready: true }) as const;
    expect(todoWaitingFor({ column: "todo", kind: null }, false, ready)).toEqual({ kind: "auto-pull-off", ready: true });
    expect(todoWaitingFor({ column: "todo", kind: null }, false, () => null)).toEqual({ kind: "auto-pull-off" });
  });
});

describe("startStillAllowed (the re-check under the project lock)", () => {
  const base: StartCheck = {
    card: { id: "b", projectId: "p", column: "todo", attention: null, dependsOn: ["a"] },
    projectId: "p",
    pickedDependsOn: ["a"],
    held: false,
    hasLiveRun: false,
    slotFree: true,
    autoPull: true,
    satisfied: () => true,
  };
  test("a pick nothing changed for starts", () => {
    expect(startStillAllowed(base)).toBe(true);
  });
  test("gone, moved, another project, or needing attention: not started", () => {
    expect(startStillAllowed({ ...base, card: null })).toBe(false);
    expect(startStillAllowed({ ...base, card: { ...base.card!, column: "backlog" } })).toBe(false);
    expect(startStillAllowed({ ...base, card: { ...base.card!, projectId: "q" } })).toBe(false);
    expect(startStillAllowed({ ...base, card: { ...base.card!, attention: "failed" } })).toBe(false);
  });
  test("held, already running, no slot, or auto-pull turned off: not started", () => {
    expect(startStillAllowed({ ...base, held: true })).toBe(false);
    expect(startStillAllowed({ ...base, hasLiveRun: true })).toBe(false);
    expect(startStillAllowed({ ...base, slotFree: false })).toBe(false);
    expect(startStillAllowed({ ...base, autoPull: false })).toBe(false);
  });
  test("a dependency added after the pick: not started (the next pass decides)", () => {
    expect(startStillAllowed({ ...base, card: { ...base.card!, dependsOn: ["a", "c"] } })).toBe(false);
    // Even when the picker saw no dependency at all.
    expect(startStillAllowed({ ...base, pickedDependsOn: [], card: { ...base.card!, dependsOn: ["a"] } })).toBe(false);
  });
  test("a dependency no longer satisfied: not started", () => {
    expect(startStillAllowed({ ...base, satisfied: (_card, dep) => dep !== "a" })).toBe(false);
  });
  test("no dependencies: reachability is not consulted", () => {
    const card = { ...base.card!, dependsOn: [] };
    expect(startStillAllowed({ ...base, card, pickedDependsOn: [], satisfied: () => false })).toBe(true);
  });
});

describe("refresh throttle", () => {
  const todo = [
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: [] },
  ];
  const cards = [
    { id: "a", column: "in_progress" },
    { id: "b", column: "todo" },
    { id: "c", column: "todo" },
  ];
  test("the key changes when a dependency changes column, or a list changes; not otherwise", () => {
    const key = reachabilityKey(todo, cards);
    expect(reachabilityKey(todo, cards.map((c) => (c.id === "c" ? { ...c, column: "in_progress" } : c)))).toBe(key);
    expect(reachabilityKey(todo, cards.map((c) => (c.id === "a" ? { ...c, column: "done" } : c)))).not.toBe(key);
    expect(reachabilityKey(todo, cards.filter((c) => c.id !== "a"))).not.toBe(key);
    expect(reachabilityKey([...todo, { id: "d", dependsOn: ["a"] }], cards)).not.toBe(key);
  });
  test("due when never run, when the key changed, or after the interval", () => {
    expect(refreshDue(undefined, "k", 0)).toBe(true);
    expect(refreshDue({ atMs: 1_000, key: "k" }, "k", 1_000 + REFRESH_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(refreshDue({ atMs: 1_000, key: "k" }, "k2", 1_001)).toBe(true);
    expect(refreshDue({ atMs: 1_000, key: "k" }, "k", 1_000 + REFRESH_MIN_INTERVAL_MS)).toBe(true);
  });
});

type Todo = DispatchInput["projects"][number]["todo"][number];
type Project = DispatchInput["projects"][number];

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

const card = (id: string, over: Partial<Todo> = {}): Todo => ({
  id,
  title: `Title ${id}`,
  attention: null,
  accountId: "acc-1",
  dependsOn: [],
  overDepth: false,
  ...over,
});

const project = (id: string, todo: ReadonlyArray<Todo>, over: Partial<Project> = {}): Project => ({
  id,
  autoPull: true,
  lastDispatchedAt: null,
  todo,
  ...over,
});

const input = (over: Partial<DispatchInput> = {}): DispatchInput => ({
  freeSlots: 3,
  nowMs: NOW,
  projects: [],
  satisfied: () => true,
  titleOf: (id) => `Title ${id}`,
  isDone: () => false,
  accountBlock: () => null,
  ...over,
});

describe("pickNext", () => {
  test("no free slots starts nothing and marks no card as waiting", () => {
    const out = pickNext(input({ freeSlots: 0, projects: [project("p", [card("a"), card("b")])] }));
    expect(out.start).toEqual([]);
    expect(out.waiting.size).toBe(0);
  });

  test("negative free slots behave like zero", () => {
    const out = pickNext(input({ freeSlots: -2, projects: [project("p", [card("a")])] }));
    expect(out.start).toEqual([]);
  });

  test("an empty board starts nothing", () => {
    expect(pickNext(input()).start).toEqual([]);
    expect(pickNext(input({ projects: [project("p", [])] })).start).toEqual([]);
  });

  test("Todo order is respected", () => {
    const out = pickNext(input({ freeSlots: 2, projects: [project("p", [card("c"), card("a"), card("b")])] }));
    expect(out.start).toEqual(["c", "a"]);
    expect(out.waiting.size).toBe(0);
  });

  test("never starts more than freeSlots", () => {
    const todo = ["a", "b", "c", "d", "e"].map((id) => card(id));
    for (const freeSlots of [1, 2, 3, 4]) {
      expect(pickNext(input({ freeSlots, projects: [project("p", todo)] })).start).toHaveLength(freeSlots);
    }
    expect(pickNext(input({ freeSlots: 10, projects: [project("p", todo)] })).start).toHaveLength(5);
  });

  test("a card with an attention is skipped and waits on attention", () => {
    const out = pickNext(input({ freeSlots: 1, projects: [project("p", [card("a", { attention: "failed" }), card("b")])] }));
    expect(out.start).toEqual(["b"]);
    expect(out.waiting.get("a")).toEqual({ kind: "attention" });
  });

  test("a card whose account needs login is skipped and waits on login", () => {
    const out = pickNext(
      input({
        projects: [project("p", [card("a", { accountId: "acc-out" }), card("b")])],
        accountBlock: (acc) => (acc === "acc-out" ? { kind: "login" } : null),
      }),
    );
    expect(out.start).toEqual(["b"]);
    expect(out.waiting.get("a")).toEqual({ kind: "login" });
  });

  test("a card whose account is rate-limited until later is skipped", () => {
    const resetsAt = "2026-12-05T13:30:00.000Z";
    const out = pickNext(
      input({
        projects: [project("p", [card("a"), card("b", { accountId: "acc-2" })])],
        accountBlock: (acc) => (acc === "acc-1" ? { kind: "rate-limit", resetsAt } : null),
      }),
    );
    expect(out.start).toEqual(["b"]);
    expect(out.waiting.get("a")).toEqual({ kind: "rate-limit", resetsAt });
  });

  test("a rate limit whose resetsAt has passed does not block", () => {
    for (const resetsAt of ["2026-12-05T11:59:59.000Z", "2026-12-05T12:00:00.000Z"]) {
      const out = pickNext(
        input({ projects: [project("p", [card("a")])], accountBlock: () => ({ kind: "rate-limit", resetsAt }) }),
      );
      expect(out.start).toEqual(["a"]);
      expect(out.waiting.size).toBe(0);
    }
  });

  test("a rate limit with an unreadable resetsAt blocks (the safe side)", () => {
    const out = pickNext(
      input({ projects: [project("p", [card("a")])], accountBlock: () => ({ kind: "rate-limit", resetsAt: "soon" }) }),
    );
    expect(out.start).toEqual([]);
    expect(out.waiting.get("a")).toEqual({ kind: "rate-limit", resetsAt: "soon" });
  });

  test("an unsatisfied dependency is skipped and names only the unsatisfied ones, in order", () => {
    const out = pickNext(
      input({
        projects: [project("p", [card("a", { dependsOn: ["x", "y", "z"] }), card("b", { dependsOn: ["y"] })])],
        satisfied: (cardId, depId) => !(cardId === "a" && (depId === "x" || depId === "z")),
      }),
    );
    expect(out.start).toEqual(["b"]);
    expect(out.waiting.get("a")).toEqual({
      kind: "dependency",
      on: [
        { id: "x", title: "Title x", done: false },
        { id: "z", title: "Title z", done: false },
      ],
    });
  });

  test("satisfied dependencies do not hold a card back", () => {
    const out = pickNext(input({ projects: [project("p", [card("a", { dependsOn: ["x"] })])] }));
    expect(out.start).toEqual(["a"]);
  });

  test("a card over the agent run depth is skipped and waits on depth", () => {
    const out = pickNext(input({ freeSlots: 5, projects: [project("p", [card("a", { overDepth: true }), card("b")])] }));
    expect(out.start).toEqual(["b"]);
    expect(out.waiting.get("a")).toEqual({ kind: "depth" });
  });

  test("many agent-created cards past the depth limit: none start, all wait on depth", () => {
    const todo = Array.from({ length: 8 }, (_, i) => card(`c${i}`, { overDepth: true }));
    const out = pickNext(input({ freeSlots: 5, projects: [project("p", todo)] }));
    expect(out.start).toEqual([]);
    for (const c of todo) expect(out.waiting.get(c.id)).toEqual({ kind: "depth" });
  });

  test("when several reasons apply, one wins in a fixed order: attention, depth, dependency, login/rate-limit", () => {
    const blockedAccount = { accountBlock: () => ({ kind: "login" }) as const, satisfied: () => false };
    const all = card("a", { attention: "failed", overDepth: true, dependsOn: ["x"] });
    expect(pickNext(input({ ...blockedAccount, projects: [project("p", [all])] })).waiting.get("a")).toEqual({
      kind: "attention",
    });
    const noAttention = card("a", { overDepth: true, dependsOn: ["x"] });
    expect(pickNext(input({ ...blockedAccount, projects: [project("p", [noAttention])] })).waiting.get("a")).toEqual({
      kind: "depth",
    });
    const depOnly = card("a", { dependsOn: ["x"] });
    expect(pickNext(input({ ...blockedAccount, projects: [project("p", [depOnly])] })).waiting.get("a")?.kind).toBe(
      "dependency",
    );
  });

  test("skipped cards are marked waiting even after the slots are used up", () => {
    const out = pickNext(
      input({ freeSlots: 1, projects: [project("p", [card("a"), card("b"), card("c", { attention: "failed" })])] }),
    );
    expect(out.start).toEqual(["a"]);
    expect(out.waiting.has("b")).toBe(false);
    expect(out.waiting.get("c")).toEqual({ kind: "attention" });
  });

  test("auto-pull off: nothing starts and every Todo card waits on auto-pull-off", () => {
    const out = pickNext(
      input({ projects: [project("p", [card("a"), card("b", { attention: "failed" })], { autoPull: false })] }),
    );
    expect(out.start).toEqual([]);
    expect(out.waiting.get("a")).toEqual({ kind: "auto-pull-off" });
    expect(out.waiting.get("b")).toEqual({ kind: "auto-pull-off" });
  });

  // AFT-564: with auto-pull off, a Todo card whose dependencies are all met is marked ready (the
  // board offers "Ready, auto-pull is off: Start"); none of them starts.
  test("auto-pull off: a card with every dependency met is ready; unmet, none, or needing the owner is not", () => {
    const out = pickNext(
      input({
        satisfied: (_card, dep) => dep !== "unmerged",
        projects: [
          project(
            "p",
            [
              card("ready", { dependsOn: ["merged"] }),
              card("blocked", { dependsOn: ["merged", "unmerged"] }),
              card("free"),
              card("failed", { dependsOn: ["merged"], attention: "failed" }),
              card("deep", { dependsOn: ["merged"], overDepth: true }),
            ],
            { autoPull: false },
          ),
        ],
      }),
    );
    expect(out.start).toEqual([]);
    expect(out.waiting.get("ready")).toEqual({ kind: "auto-pull-off", ready: true });
    for (const id of ["blocked", "free", "failed", "deep"]) expect(out.waiting.get(id)).toEqual({ kind: "auto-pull-off" });
  });

  test("auto-pull off is reported even with no free slots", () => {
    const out = pickNext(input({ freeSlots: 0, projects: [project("p", [card("a")], { autoPull: false })] }));
    expect(out.waiting.get("a")).toEqual({ kind: "auto-pull-off" });
  });

  test("auto-pull off in one project does not stop another", () => {
    const out = pickNext(
      input({
        projects: [project("off", [card("a")], { autoPull: false }), project("on", [card("b")])],
      }),
    );
    expect(out.start).toEqual(["b"]);
    expect(out.waiting.get("a")).toEqual({ kind: "auto-pull-off" });
  });

  test("two projects with 2 slots: one each, longest-idle first", () => {
    const out = pickNext(
      input({
        freeSlots: 2,
        projects: [
          project("recent", [card("r1"), card("r2")], { lastDispatchedAt: NOW - 1_000 }),
          project("idle", [card("i1"), card("i2")], { lastDispatchedAt: NOW - 60_000 }),
        ],
      }),
    );
    expect(out.start).toEqual(["i1", "r1"]);
  });

  test("a project never dispatched counts as longest idle; ties keep input order", () => {
    const out = pickNext(
      input({
        freeSlots: 3,
        projects: [
          project("a", [card("a1")], { lastDispatchedAt: 5 }),
          project("b", [card("b1")], { lastDispatchedAt: null }),
          project("c", [card("c1")], { lastDispatchedAt: 5 }),
        ],
      }),
    );
    expect(out.start).toEqual(["b1", "a1", "c1"]);
  });

  test("turns continue round-robin and skip projects with nothing to start", () => {
    const out = pickNext(
      input({
        freeSlots: 5,
        projects: [
          project("a", [card("a1"), card("a2"), card("a3")], { lastDispatchedAt: 1 }),
          project("b", [card("b1")], { lastDispatchedAt: 2 }),
          project("c", [card("c1", { attention: "failed" })], { lastDispatchedAt: 0 }),
        ],
      }),
    );
    expect(out.start).toEqual(["a1", "b1", "a2", "a3"]);
    expect(out.waiting.get("c1")).toEqual({ kind: "attention" });
  });

  test("a blocked card in one project does not use a turn", () => {
    const out = pickNext(
      input({
        freeSlots: 2,
        projects: [
          project("a", [card("a1", { overDepth: true }), card("a2")], { lastDispatchedAt: 0 }),
          project("b", [card("b1")], { lastDispatchedAt: 1 }),
        ],
      }),
    );
    expect(out.start).toEqual(["a2", "b1"]);
  });

  test("is pure: the same input gives the same output and the input is not mutated", () => {
    const projects = [project("p", [card("b"), card("a")], { lastDispatchedAt: 3 }), project("q", [card("c")])];
    const snapshot = JSON.stringify(projects);
    const i = input({ freeSlots: 2, projects });
    const first = pickNext(i);
    const second = pickNext(i);
    expect(second.start).toEqual(first.start);
    expect([...second.waiting]).toEqual([...first.waiting]);
    expect(JSON.stringify(projects)).toBe(snapshot);
  });
});

describe("dispatchCaller (owner ruling: a non-owner's prompt never runs as this Mac)", () => {
  test("a card only the owner wrote runs as this Mac", () => {
    expect(dispatchCaller(null)).toEqual({ caller: "local", starterAccountId: undefined });
  });
  test("a card a non-owner wrote runs as them", () => {
    expect(dispatchCaller("acc-c")).toEqual({ caller: "remote-non-owner", starterAccountId: "acc-c" });
  });
  test("an unknown non-owner is still a non-owner", () => {
    expect(nonOwnerAuthorOf(undefined)).toBe(UNKNOWN_NON_OWNER);
    expect(dispatchCaller(UNKNOWN_NON_OWNER)).toEqual({ caller: "remote-non-owner", starterAccountId: undefined });
    expect(nonOwnerAuthorOf({ accountId: "acc-c" })).toBe("acc-c");
  });
});

describe("pickNext: card fields (priority, then rank; aging)", () => {
  const HOUR = 60 * 60_000;
  test("a higher priority starts first, whatever its place in To do; equal priorities keep rank order", () => {
    const out = pickNext(
      input({
        freeSlots: 3,
        projects: [
          project("p", [
            card("low", { priority: "low" }),
            card("m1"),
            card("urgent", { priority: "urgent" }),
            card("m2", { priority: "medium" }),
            card("high", { priority: "high" }),
          ]),
        ],
      }),
    );
    expect(out.start).toEqual(["urgent", "high", "m1"]);
  });

  test("no priority waits behind low", () => {
    const out = pickNext(input({ freeSlots: 2, projects: [project("p", [card("none", { priority: "none" }), card("low", { priority: "low" })])] }));
    expect(out.start).toEqual(["low", "none"]);
  });

  test("a key fix in a busy project starts before another project's medium card", () => {
    const out = pickNext(
      input({
        freeSlots: 1,
        projects: [project("a", [card("a1"), card("a2")]), project("b", [card("b1"), card("fix", { priority: "urgent" })])],
      }),
    );
    expect(out.start).toEqual(["fix"]);
  });

  test("equal priorities across projects still take turns", () => {
    const out = pickNext(
      input({ freeSlots: 4, projects: [project("a", [card("a1"), card("a2")]), project("b", [card("b1"), card("b2")])] }),
    );
    expect(out.start).toEqual(["a1", "b1", "a2", "b2"]);
  });

  test("a card waiting past the aging time is raised one level, never to urgent", () => {
    const old = NOW - 49 * HOUR;
    const out = pickNext(
      input({
        freeSlots: 1,
        projects: [project("p", [card("m"), card("oldLow", { priority: "low", waitingSinceMs: old })])],
      }),
    );
    // Low aged to Medium ties with the Medium card: rank order decides.
    expect(out.start).toEqual(["m"]);
    expect(pickPriority({ priority: "low", waitingSinceMs: old }, NOW)).toBe("medium");
    expect(pickPriority({ priority: "medium", waitingSinceMs: old }, NOW)).toBe("high");
    expect(pickPriority({ priority: "high", waitingSinceMs: old }, NOW)).toBe("high");
    expect(pickPriority({ priority: "none", waitingSinceMs: old }, NOW)).toBe("low");
    expect(pickPriority({ priority: "low", waitingSinceMs: NOW - HOUR }, NOW)).toBe("low");
    expect(pickPriority({ priority: "low", waitingSinceMs: null }, NOW)).toBe("low");
    // An aged Medium card passes a fresh one above it.
    const aged = pickNext(
      input({ freeSlots: 1, projects: [project("p", [card("fresh"), card("waited", { waitingSinceMs: old })])] }),
    );
    expect(aged.start).toEqual(["waited"]);
  });

  test("dependencies, attention and account limits still skip a higher priority card", () => {
    const out = pickNext(
      input({
        freeSlots: 1,
        satisfied: (_card, dep) => dep !== "x",
        projects: [
          project("p", [
            card("urgentDep", { priority: "urgent", dependsOn: ["x"] }),
            card("urgentAttention", { priority: "urgent", attention: "failed" }),
            card("urgentLimited", { priority: "urgent", accountId: "acc-out" }),
            card("medium"),
          ]),
        ],
        accountBlock: (id) => (id === "acc-out" ? { kind: "login" } : null),
      }),
    );
    expect(out.start).toEqual(["medium"]);
    expect(out.waiting.get("urgentDep")?.kind).toBe("dependency");
    expect(out.waiting.get("urgentAttention")).toEqual({ kind: "attention" });
    expect(out.waiting.get("urgentLimited")).toEqual({ kind: "login" });
  });
});

describe("P7b WIP limits (the first Started column's `capacity`)", () => {
  test("a project takes at most its capacity this pass; the others still get the free slots", () => {
    const out = pickNext(
      input({
        freeSlots: 4,
        projects: [project("p", [card("a"), card("b"), card("c")], { capacity: 1 }), project("q", [card("x"), card("y")])],
      }),
    );
    expect(out.start.filter((id) => ["a", "b", "c"].includes(id))).toEqual(["a"]);
    expect(out.start).toEqual(expect.arrayContaining(["x", "y"]));
  });
  test("a full column (capacity 0) starts nothing; no capacity is no limit", () => {
    expect(pickNext(input({ projects: [project("p", [card("a")], { capacity: 0 })] })).start).toEqual([]);
    expect(pickNext(input({ projects: [project("p", [card("a"), card("b")])] })).start).toEqual(["a", "b"]);
  });
  test("the re-check refuses a pick once the column is full", () => {
    const base: StartCheck = {
      card: { id: "b", projectId: "p", column: "todo", attention: null, dependsOn: [] },
      projectId: "p",
      pickedDependsOn: [],
      held: false,
      hasLiveRun: false,
      slotFree: true,
      autoPull: true,
      satisfied: () => true,
    };
    expect(startStillAllowed({ ...base, wipFree: false })).toBe(false);
    expect(startStillAllowed({ ...base, wipFree: true })).toBe(true);
    expect(startStillAllowed(base)).toBe(true);
  });
});

describe("AFT-606: a loose follow-up an open card waits on is pulled", () => {
  test("waitedOnIds: what open cards wait on (Done and archived cards wait on nothing)", () => {
    const ids = waitedOnIds([
      { column: "todo", attention: null, dependsOn: ["f1"] },
      { column: "done", attention: null, dependsOn: ["f2"] },
      { column: "backlog", attention: "cancelled", dependsOn: ["f3"] },
      { column: "backlog", attention: null, dependsOn: ["f4"] },
    ]);
    expect([...ids].sort()).toEqual(["f1", "f4"]);
  });

  test("a follow-up in To do: pulled and shown as ordinary when waited on, else left for the weekly batch", () => {
    const followUp = { column: "todo", kind: "follow-up" as const, parentId: null };
    expect(autoPullable(followUp)).toBe(false);
    expect(autoPullable(followUp, true)).toBe(true);
    expect(todoWaitingFor(followUp, true, () => null)).toEqual({ kind: "follow-up" });
    expect(todoWaitingFor(followUp, true, () => null, true)).toBeNull();
    const check = {
      card: { id: "f", projectId: "p", column: "todo", attention: null, dependsOn: [], kind: "follow-up" as const },
      projectId: "p",
      pickedDependsOn: [],
      held: false,
      hasLiveRun: false,
      slotFree: true,
      autoPull: true,
      satisfied: () => true,
    };
    expect(startStillAllowed(check)).toBe(false);
    expect(startStillAllowed({ ...check, wanted: true })).toBe(true);
  });
});
