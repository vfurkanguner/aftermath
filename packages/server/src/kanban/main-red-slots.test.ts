import { type BoardCard, MAIN_RED_SLOT_WAIT_LONG_MS, needsYouOf, TEST_QUEUED_KIND, TEST_QUEUED_LONG_MS } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import {
  bugApproveRefusal,
  BUG_PROOF_MISSING_AT_DONE_LINE,
  BUG_PROOF_MISSING_COPY,
  bugProofMissingAtDone,
  redTestsOf,
  REVIEW_BUG_TEST_STAGE_SECTION,
  reviewBugSection,
  testStageBugProof,
  testStageProofApplies,
} from "./card-fields.js";
import { mainRedCardsDescription } from "./main-red.js";
import {
  couldTakeSlot,
  joinSlotLine,
  mainRedStanding,
  testClaimable,
  testQueueOrder,
  waitsForTestTurn,
  WholeSuiteSlot,
} from "./test-slots.js";

test("the jump line counts only runs that could have taken the slot: never a held one, a retry waiting, or a rate-limited one", () => {
  expect(couldTakeSlot({ standing: null, retryWaiting: false, limited: false })).toBe(true);
  expect(couldTakeSlot({ standing: "held", retryWaiting: false, limited: false })).toBe(false);
  expect(couldTakeSlot({ standing: "first", retryWaiting: false, limited: false })).toBe(false);
  expect(couldTakeSlot({ standing: null, retryWaiting: true, limited: false })).toBe(false);
  expect(couldTakeSlot({ standing: null, retryWaiting: false, limited: true })).toBe(false);
});

test("shortcut: the review of a red main's tests-only fix is told the Test stage records the proof, never to ask for one", () => {
  const fence = (t: string) => `\`\`\`\n${t}\n\`\`\``;
  expect(reviewBugSection(null, fence, true)).toBe(REVIEW_BUG_TEST_STAGE_SECTION);
  expect(REVIEW_BUG_TEST_STAGE_SECTION).toContain("not a finding");
  expect(REVIEW_BUG_TEST_STAGE_SECTION).not.toContain('Submit "changes"');
  // Without the shortcut: unchanged (no approve without a recorded test).
  expect(reviewBugSection(null, fence)).toContain('Submit "changes"');
  // A recorded proof is reviewed as such, shortcut or not.
  const proof = { testFile: "e2e/a.spec.ts", testName: "a", command: "c", failedBefore: "f", passedAfter: "p", recordedAt: "t" };
  expect(reviewBugSection(proof, fence, true)).toContain("Test: e2e/a.spec.ts — a");
});

test("the whole-suite slot's line: the red main's card's run goes before every waiting run but an earlier red one", () => {
  const slot = new WholeSuiteSlot<string>();
  expect(slot.request("running")).toBe(true);
  expect(slot.request("a")).toBe(false);
  expect(slot.request("b")).toBe(false);
  expect(slot.request("red-1", true)).toBe(false);
  expect(slot.request("red-2", true)).toBe(false);
  slot.release("running");
  const order: string[] = [];
  for (let next = slot.next(); next !== null; next = slot.next()) {
    order.push(next);
    slot.grant(next);
    slot.release(next);
  }
  expect(order).toEqual(["red-1", "red-2", "a", "b"]);
});

test("shortcut: a red main's light tests-only bug fix takes its proof from its Test stage; nothing else does", () => {
  const base = {
    type: "bug" as const,
    proof: null,
    mainRedCard: true,
    light: true,
    changedPaths: ["e2e/phase-14-git-panel.spec.ts", "e2e/helpers/git.ts"],
  };
  expect(testStageProofApplies(base)).toBe(true);
  expect(testStageProofApplies({ ...base, changedPaths: [...base.changedPaths, "packages/server/src/git.ts"] })).toBe(false);
  expect(testStageProofApplies({ ...base, light: false })).toBe(false);
  expect(testStageProofApplies({ ...base, mainRedCard: false })).toBe(false);
  expect(testStageProofApplies({ ...base, type: "feature" as const })).toBe(false);
  expect(testStageProofApplies({ ...base, changedPaths: [] })).toBe(false);
  expect(testStageProofApplies({ ...base, changedPaths: null })).toBe(false);
  // The review's approve: refused without a proof, unless the shortcut applies.
  expect(bugApproveRefusal({ type: "bug", proof: null, changedPaths: base.changedPaths })).toBe(BUG_PROOF_MISSING_COPY);
  expect(bugApproveRefusal({ type: "bug", proof: null, changedPaths: base.changedPaths, testStageProof: true })).toBeNull();
});

test("shortcut: the proof a passed Test run records names the spec, the red-on-main tests and the run", () => {
  const description = mainRedCardsDescription({
    sha: "abc",
    at: "2026-12-15T01:00:00Z",
    failures: [
      { name: "e2e/phase-14-git-panel.spec.ts › stages a file", message: "boom" },
      { name: "e2e/phase-14-git-panel.spec.ts › commits", message: "bang" },
    ],
    cards: [{ id: "c1", title: "Status bar ports" }],
  });
  expect(redTestsOf(description)).toEqual(["e2e/phase-14-git-panel.spec.ts › stages a file", "e2e/phase-14-git-panel.spec.ts › commits"]);
  const proof = testStageBugProof({
    changedPaths: ["e2e/helpers/git.ts", "e2e/phase-14-git-panel.spec.ts"],
    description,
    runId: "run-9",
    passed: 4,
    nowIso: "2026-12-15T02:00:00Z",
  });
  expect(proof).toEqual({
    testFile: "e2e/phase-14-git-panel.spec.ts",
    testName: "e2e/phase-14-git-panel.spec.ts › stages a file, e2e/phase-14-git-panel.spec.ts › commits",
    command: "The card's Test stage (its affected e2e tests)",
    failedBefore:
      "Fails at the base: the red-on-main record (this card's description): e2e/phase-14-git-panel.spec.ts › stages a file; e2e/phase-14-git-panel.spec.ts › commits",
    passedAfter: "Passes after: this Test run (run-9), 4 passed, 0 failed",
    recordedAt: "2026-12-15T02:00:00Z",
  });
  expect(testStageBugProof({ changedPaths: ["README.md"], description, runId: "r", passed: 1, nowIso: "x" })).toBeNull();
});

test("shortcut: a bug that passes its Test stage with no proof, stored or written by the run, is flagged", () => {
  const proof = { testFile: "e2e/a.spec.ts", testName: "a", command: "c", failedBefore: "f", passedAfter: "p", recordedAt: "t" };
  // The Test stage could not write the proof (change unread, or no longer the red main's card).
  expect(bugProofMissingAtDone({ type: "bug", proof: null, written: false })).toBe(true);
  expect(BUG_PROOF_MISSING_AT_DONE_LINE).toContain("No regression test recorded");
  // Written by this run, or already recorded: nothing to flag.
  expect(bugProofMissingAtDone({ type: "bug", proof: null, written: true })).toBe(false);
  expect(bugProofMissingAtDone({ type: "bug", proof, written: false })).toBe(false);
  // Not a bug: no proof is needed.
  expect(bugProofMissingAtDone({ type: "feature", proof: null, written: false })).toBe(false);
  expect(bugProofMissingAtDone({ type: null, proof: null, written: false })).toBe(false);
});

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
