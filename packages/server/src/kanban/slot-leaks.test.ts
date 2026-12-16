import { expect, test } from "vite-plus/test";
import { precheckNoSlotResult, precheckSlotWhy, precheckWaitingLine, PRECHECK_SLOT_WAIT_MS } from "./precheck.js";
import {
  holderViewOf,
  leakedSlotHolders,
  SLOT_LEAK_GRACE_MS,
  slotHolderLabel,
  slotLogLine,
  TestSlots,
  WholeSuiteSlot,
} from "./test-slots.js";

test("owner 2026-12-16: every slot grant, release, wait and leak is one log line naming the run and its card", () => {
  const precheck = holderViewOf({ id: "precheck-1a2b", kind: "precheck", cardId: "8088b4ae", slotSinceMs: 5 });
  expect(precheck).toEqual({ kind: "precheck", id: "precheck-1a2b", card: "8088b4ae", sinceMs: 5 });
  // A card's Test run is a LiveRun (kind test, its claim time); a probe is a main holder with -bisect-.
  expect(holderViewOf({ id: "run-9", kind: "test", cardId: "c1", claimedAtMs: 7 })).toEqual({ kind: "test", id: "run-9", card: "c1", sinceMs: 7 });
  expect(holderViewOf({ id: "nightly-3-bisect-1", kind: "main" }).kind).toBe("probe");
  expect(holderViewOf({ id: "nightly-3", kind: "main" }).kind).toBe("main");
  expect(holderViewOf({ id: "x" }).kind).toBe("unknown");

  const main = holderViewOf({ id: "nightly-3", kind: "main" });
  expect(slotLogLine({ event: "grant", holder: precheck, held: 1, limit: 3 })).toBe(
    "test slot: granted to precheck run precheck-1a2b (card 8088b4ae); 1/3 held",
  );
  expect(slotLogLine({ event: "release", holder: main, held: 0, limit: 3 })).toBe("test slot: released by main run nightly-3; 0/3 held");
  expect(slotLogLine({ event: "leak", holder: main, held: 0, limit: 1 })).toBe(
    "test slot: leaked by main run nightly-3 (its run is gone), released; 0/1 held",
  );
  expect(slotLogLine({ event: "wait", holder: precheck, held: 1, limit: 1, why: "every test slot (1) is held: x" })).toBe(
    "test slot: precheck run precheck-1a2b (card 8088b4ae) waits: every test slot (1) is held: x; 1/1 held",
  );
});

/*
 * Harness 2026-12-16 (AFT-521's night): a card's `board_run_e2e` waited four whole turns for a test
 * slot while nothing ran. A slot held by a run that is gone is released after a grace, and a waiting
 * pre-review run is told who holds the slots.
 */

test("a slot held by a run that is gone is released once it has been gone for the grace, never sooner", () => {
  const slots = new TestSlots<{ id: string }>(1);
  const gone = { id: "main-batch-1" };
  const live = { id: "card-run" };
  const alive = new Set([live]);
  expect(slots.take(gone)).toBe(true);
  // Every slot held: a pre-review run cannot get one.
  expect(slots.free()).toBe(false);
  const deadSince = new Map<{ id: string }, number>();
  const sweep = (nowMs: number) => leakedSlotHolders({ held: slots.holders(), alive: (h) => alive.has(h), deadSince, nowMs });

  // First seen gone: remembered, not released (a run between two states for a moment is no leak).
  expect(sweep(1_000)).toEqual([]);
  expect(sweep(1_000 + SLOT_LEAK_GRACE_MS - 1)).toEqual([]);
  // Gone for the grace: leaked.
  const leaked = sweep(1_000 + SLOT_LEAK_GRACE_MS);
  expect(leaked).toEqual([gone]);
  for (const h of leaked) slots.release(h);
  expect(slots.free()).toBe(true);
  expect(deadSince.size).toBe(0);

  // A live holder is never released, and one seen alive again starts its grace afresh.
  expect(slots.take(live)).toBe(true);
  alive.delete(live);
  expect(sweep(10_000)).toEqual([]);
  alive.add(live);
  expect(sweep(10_000 + SLOT_LEAK_GRACE_MS)).toEqual([]);
  alive.delete(live);
  expect(sweep(10_000 + SLOT_LEAK_GRACE_MS + 1)).toEqual([]);
  expect(sweep(10_000 + 2 * SLOT_LEAK_GRACE_MS + 1)).toEqual([live]);
});

test("a holder that gave its slot back is forgotten; the whole-suite slot names its holder", () => {
  const deadSince = new Map<string, number>([["old", 0]]);
  expect(leakedSlotHolders({ held: [], alive: () => false, deadSince, nowMs: SLOT_LEAK_GRACE_MS * 10 })).toEqual([]);
  expect(deadSince.size).toBe(0);
  const whole = new WholeSuiteSlot<string>();
  expect(whole.current()).toBeNull();
  whole.request("m1");
  expect(whole.current()).toBe("m1");
  const sweep = () => leakedSlotHolders({ held: [whole.current()!], alive: () => false, deadSince, nowMs: 0, graceMs: 0 });
  // Seen gone first, then released at the next sweep.
  expect(sweep()).toEqual([]);
  expect(sweep()).toEqual(["m1"]);
});

test("a waiting board_run_e2e is told who holds the test slots, a paused board and its App URL", () => {
  const now = 100 * 60_000;
  expect(slotHolderLabel({ kind: "main", id: "nightly-7", sinceMs: now - 41 * 60_000 }, now)).toBe("main's whole-suite run nightly-7 (for 41 min)");
  expect(slotHolderLabel({ kind: "probe", id: "nightly-7-bisect-1" }, now)).toBe("main's bisection probe nightly-7-bisect-1");
  expect(slotHolderLabel({ kind: "test", id: "r1", card: "8088b4ae" }, now)).toBe("card 8088b4ae's Test run");
  expect(slotHolderLabel({ kind: "precheck", id: "precheck-x", card: "c2" }, now)).toBe("card c2's board_run_e2e run");
  expect(slotHolderLabel({ kind: "unknown", id: "r9" }, now)).toBe("run r9");

  expect(precheckSlotWhy({ holders: ["main's whole-suite run m1 (for 3 min)"], limit: 1, dispatchHeld: false, appUrlHeldBy: null, ahead: 0 })).toBe(
    "every test slot (1) is held: main's whole-suite run m1 (for 3 min)",
  );
  expect(precheckSlotWhy({ holders: [], limit: 3, dispatchHeld: true, appUrlHeldBy: "card c1's Test run", ahead: 2 })).toBe(
    "the board holds every new start while an app update installs; the project's App URL is in use by card c1's Test run; 2 other suites wait before it",
  );
  expect(precheckSlotWhy({ holders: ["a"], limit: 3, dispatchHeld: false, appUrlHeldBy: null, ahead: 0 })).toBe(
    "a test slot is free (1 of 3 held), its turn in line is next",
  );

  expect(precheckWaitingLine("Claude", "why", PRECHECK_SLOT_WAIT_MS)).toBe("board_run_e2e (asked by Claude) waits for a test slot, at most 15 min: why");
  expect(precheckNoSlotResult(PRECHECK_SLOT_WAIT_MS, "why", 2)).toMatchObject({
    result: "no-slot",
    waitingFor: "why",
    runsLeftThisRound: 2,
    summary: expect.stringMatching(/^No test slot came free within 15 min, so the e2e run did not start \(why\)\. It does not count/),
  });
});
