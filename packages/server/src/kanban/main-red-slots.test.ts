import { type BoardCard, MAIN_RED_SLOT_WAIT_LONG_MS, needsYouOf, TEST_QUEUED_KIND, TEST_QUEUED_LONG_MS } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { joinSlotLine, mainRedStanding, testClaimable, testQueueOrder, waitsForTestTurn } from "./test-slots.js";

/*
 * Harness 2026-12-15: while a project's main is red (an open "main is red" card holds its merges),
 * that card's e2e runs go first in the test-slot queue and other cards' Test runs of the project wait.
 */

test("a run's standing: the red card's own is first, another card's of a red project is held, a green project's is neither", () => {
  const red = new Set(["red"]);
  expect(mainRedStanding(red, "red")).toBe("first");
  expect(mainRedStanding(red, "other")).toBe("held");
  expect(mainRedStanding(undefined, "other")).toBeNull();
  expect(mainRedStanding(new Set(), "other")).toBeNull();
});

test("the test queue: the red card's run first, before a higher priority or an older request; then priority, then age", () => {
  const run = (id: string, standing: "first" | "held" | null, priority: number, requestedAt: string) => ({ id, standing, priority, requestedAt });
  const queue = [
    run("old-high", "held", 0, "2026-12-15T00:00:00Z"),
    run("green-urgent", null, 0, "2026-12-15T00:30:00Z"),
    run("red", "first", 2, "2026-12-15T01:00:00Z"),
    run("green-low", null, 3, "2026-12-15T00:10:00Z"),
  ];
  expect([...queue].sort(testQueueOrder).map((r) => r.id)).toEqual(["red", "old-high", "green-urgent", "green-low"]);
  // Main green: the usual order (priority, then the oldest request).
  const green = queue.map((r) => ({ ...r, standing: null }));
  expect([...green].sort(testQueueOrder).map((r) => r.id)).toEqual(["old-high", "green-urgent", "red", "green-low"]);
});

test("held: another card's Test run of a red project is never claimed, even with every slot free; running ones are untouched", () => {
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: false, mainRedHeld: true })).toBe(false);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: false, mainRedHeld: false })).toBe(true);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: false })).toBe(true);
  // A held run reserves no agent slot for its test-writing turn either.
  expect(waitsForTestTurn({ kind: "test", phase: "queued", wantsTurn: true, held: true })).toBe(false);
});

test("the slot line for suites outside the Test stage: the red card's goes before every other waiting one, behind an earlier red one", () => {
  type H = { readonly id: string; readonly mainRed?: boolean };
  const line: H[] = [];
  expect(joinSlotLine(line, { id: "nightly" })).toBe(false);
  expect(joinSlotLine(line, { id: "other" })).toBe(false);
  expect(joinSlotLine(line, { id: "red-1", mainRed: true })).toBe(true);
  expect(joinSlotLine(line, { id: "red-2", mainRed: true })).toBe(true);
  expect(line.map((h) => h.id)).toEqual(["red-1", "red-2", "nightly", "other"]);
  // Nobody to pass: it went ahead of no one.
  expect(joinSlotLine([], { id: "red", mainRed: true })).toBe(false);
});

test("Needs you: the red card only past 15 min waiting for a slot; a Test run held for the red main never for that wait", () => {
  const card = (extra: Partial<BoardCard>) =>
    ({ column: "test", badge: "queued", merge: null, risk: null, rounds: 0, ...extra }) as unknown as BoardCard;
  expect(needsYouOf(card({ mainRedSlot: { standing: "first", waitingMs: MAIN_RED_SLOT_WAIT_LONG_MS - 60_000 } }))).toBeNull();
  expect(needsYouOf(card({ mainRedSlot: { standing: "first", waitingMs: 16 * 60_000 } }))).toMatchObject({
    kind: TEST_QUEUED_KIND,
    reason: "Main is red: its e2e run has waited 16 min for a test slot",
  });
  // Its `board_run_e2e` waits while the card is In progress (running badge): flagged all the same.
  expect(needsYouOf(card({ column: "in_progress", badge: "running", mainRedSlot: { standing: "first", waitingMs: 20 * 60_000 } }))).toMatchObject({
    kind: TEST_QUEUED_KIND,
  });
  // Held for the red main: an expected wait, not the owner's.
  expect(needsYouOf(card({ testQueuedMs: TEST_QUEUED_LONG_MS * 3, mainRedSlot: { standing: "held", waitingMs: TEST_QUEUED_LONG_MS * 3 } }))).toBeNull();
  // Main green: the usual 20 min rule.
  expect(needsYouOf(card({ testQueuedMs: TEST_QUEUED_LONG_MS }))).toMatchObject({ kind: TEST_QUEUED_KIND });
});
