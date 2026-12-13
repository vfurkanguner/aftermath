import { describe, expect, test } from "vite-plus/test";
import { type DispatchInput, pickNext } from "./dispatcher.js";
import { dispatchFreeSlots, waitsForTestTurn } from "./test-slots.js";

/*
 * Harness 2026-12-13 (test runs starved): 8 test runs sat queued for over an hour while the
 * dispatcher kept every agent slot (`board.maxRunning` = 6) busy with new To do cards. A test run
 * that writes e2e tests first needs an agent slot for its turn; each finished implementation freed
 * one that the dispatcher handed to the next To do card. The dispatcher now leaves the slots that
 * waiting test turns need (`dispatchFreeSlots`).
 */

type Todo = DispatchInput["projects"][number]["todo"][number];
const todo = (id: string): Todo => ({ id, title: id, attention: null, accountId: "acc", dependsOn: [], overDepth: false });
const picks = (freeSlots: number, ids: ReadonlyArray<string>) =>
  pickNext({
    freeSlots,
    nowMs: Date.parse("2026-12-13T03:15:00.000Z"),
    projects: [{ id: "p", autoPull: true, lastDispatchedAt: null, todo: ids.map(todo) }],
    satisfied: () => true,
    titleOf: (id) => id,
    isDone: () => false,
    accountBlock: () => null,
  }).start;

describe("dispatch order: a waiting test turn before a new To do card", () => {
  test("the last free agent slot is not given to a new card while a test turn waits for it", () => {
    // 6 slots, 5 implementations running, one just finished: 1 free; a test run waits for its turn.
    const free = dispatchFreeSlots({ maxRunning: 6, used: 5, queuedAgentRuns: 0, waitingTestTurns: 1, testSlotLimit: 2 });
    expect(free).toBe(0);
    expect(picks(free, ["ui-v2-a", "ui-v2-b"])).toEqual([]);
  });

  test("max running 2: one running, a test turn queued: no To do card starts", () => {
    expect(picks(dispatchFreeSlots({ maxRunning: 2, used: 1, queuedAgentRuns: 0, waitingTestTurns: 1, testSlotLimit: 1 }), ["new"])).toEqual([]);
  });

  test("slots beyond the waiting turns still go to To do cards", () => {
    const free = dispatchFreeSlots({ maxRunning: 6, used: 2, queuedAgentRuns: 1, waitingTestTurns: 1, testSlotLimit: 2 });
    expect(free).toBe(2);
    expect(picks(free, ["a", "b", "c"])).toEqual(["a", "b"]);
  });

  test("no waiting test turn: the dispatcher takes every free slot, as before", () => {
    expect(dispatchFreeSlots({ maxRunning: 6, used: 5, queuedAgentRuns: 0, waitingTestTurns: 0, testSlotLimit: 2 })).toBe(1);
  });

  test("waiting turns are capped at the test slots (no more can run at once), and the result is never negative", () => {
    // 8 test turns wait (the incident), but only 2 test slots: 2 agent slots are kept for them.
    expect(dispatchFreeSlots({ maxRunning: 6, used: 2, queuedAgentRuns: 0, waitingTestTurns: 8, testSlotLimit: 2 })).toBe(2);
    expect(dispatchFreeSlots({ maxRunning: 2, used: 2, queuedAgentRuns: 3, waitingTestTurns: 4, testSlotLimit: 3 })).toBe(0);
  });
});

describe("waitsForTestTurn", () => {
  const run = (over: Partial<Parameters<typeof waitsForTestTurn>[0]>) =>
    waitsForTestTurn({ kind: "test", phase: "queued", wantsTurn: true, slotless: false, held: false, ...over });
  test("a queued test run known to want its turn", () => {
    expect(run({})).toBe(true);
  });
  test("a claimed test run still deciding (slotless) may need one", () => {
    expect(run({ phase: "starting", wantsTurn: false, slotless: true })).toBe(true);
  });
  test("not: a test run not known to need a turn, one held by a retry or rate limit, one holding its slot, or another kind", () => {
    expect(run({ wantsTurn: false })).toBe(false);
    expect(run({ held: true })).toBe(false);
    expect(run({ phase: "starting", slotless: false })).toBe(false);
    expect(run({ phase: "running" })).toBe(false);
    expect(run({ phase: "suite" })).toBe(false);
    expect(run({ kind: "review" })).toBe(false);
  });
});
