import type { CardMerge } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  canLeaveMergeQueue,
  canMarkMergedFromMenu,
  canMerge,
  canRevert,
  inMergeQueue,
  mergeBadgeText,
  mergeQueueText,
  mergeTone,
  nextMergeableId,
  ordinal,
  REVERT_NEEDS_CARD,
} from "./merge-view";

const m = (over: Partial<CardMerge>): CardMerge => ({
  state: "queued",
  reason: null,
  queuedBy: "pipeline",
  mergedSha: null,
  position: null,
  ...over,
});

describe("merge badge copy (C3 §4)", () => {
  test("each state in the spec's words", () => {
    expect(mergeBadgeText(m({ position: 2 }), "done")).toBe("Queued for merge (2nd)");
    expect(mergeBadgeText(m({ state: "merging", reason: "typecheck" }), "done")).toBe("Merging — typecheck");
    expect(mergeBadgeText(m({ state: "merged", mergedSha: "0123456789abcdef" }), "done")).toBe("Merged as 0123456");
    expect(mergeBadgeText(m({ state: "conflict", reason: "Conflict with main in: a.ts." }), "in_progress")).toBe(
      "Conflict — back to work",
    );
    expect(mergeBadgeText(m({ state: "failed", reason: "typecheck" }), "in_progress")).toBe("Check failed: typecheck");
    expect(mergeBadgeText(m({ state: "waiting", reason: "detached HEAD" }), "done")).toBe("Waiting: detached HEAD");
    expect(mergeBadgeText(m({ state: "reverted" }), "done")).toBe("Reverted");
    expect(mergeBadgeText(m({ state: "merged", reason: REVERT_NEEDS_CARD, mergedSha: "abc" }), "done")).toBe(
      "Revert needs a card",
    );
  });

  test("a failure still in Merge is a refusal, not a check", () => {
    expect(mergeBadgeText(m({ state: "failed", reason: "changed after its approval" }), "merge")).toBe(
      "Not merged: changed after its approval",
    );
  });

  test("ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "101st",
      "111th",
    ]);
  });

  test("tone", () => {
    expect(mergeTone(m({ state: "failed" }))).toBe("danger");
    expect(mergeTone(m({ state: "waiting" }))).toBe("warn");
    expect(mergeTone(m({ state: "merged", reason: REVERT_NEEDS_CARD }))).toBe("warn");
    expect(mergeTone(m({ state: "merged" }))).toBeNull();
  });
});

describe("merge buttons and the header count", () => {
  test("Merge: Merge cards the queue does not hold, and Done cards that passed Merge", () => {
    // A card that passed Merge into Done (auto merge off): Merge sends it back into Merge.
    expect(canMerge("done", null, false)).toBe(true);
    expect(canMerge("done", null, true)).toBe(false);
    expect(canMerge("done", null, null)).toBe(false);
    // In Merge: refused or never queued ("Merge now"); never one the queue holds.
    expect(canMerge("merge", m({ state: "failed" }), true)).toBe(true);
    expect(canMerge("merge", null, true)).toBe(true);
    expect(canMerge("merge", m({ state: "queued" }), false)).toBe(false);
    expect(canMerge("merge", m({ state: "merging" }), true)).toBe(false);
    // Done is on main: a merged or reverted card never offers Merge.
    expect(canMerge("done", m({ state: "failed" }), true)).toBe(false);
    expect(canMerge("done", m({ state: "merged" }), false)).toBe(false);
    expect(canMerge("done", m({ state: "reverted" }), false)).toBe(false);
    expect(canMerge("review", null, false)).toBe(false);
  });

  test("Merge now: the first Merge card the owner can merge, from the cards as they are now", () => {
    const cards = new Map<string, { column: "merge"; merge: CardMerge | null }>([
      ["a", { column: "merge", merge: m({ state: "queued" }) }],
      ["b", { column: "merge", merge: m({ state: "merging" }) }],
    ]);
    const read = (id: string) => cards.get(id);
    expect(nextMergeableId(["a", "b"], read, true)).toBeNull();
    // The queue count did not change, only b's merge state: the selector sees it.
    cards.set("b", { column: "merge", merge: m({ state: "conflict" }) });
    expect(nextMergeableId(["a", "b"], read, true)).toBe("b");
    cards.set("a", { column: "merge", merge: null });
    expect(nextMergeableId(["a", "b"], read, true)).toBe("a");
    // An id with no card (gone) is skipped; an empty column has none.
    expect(nextMergeableId(["gone", "b"], read, true)).toBe("b");
    expect(nextMergeableId([], read, true)).toBeNull();
  });

  test("Revert: merged cards only, not once it fell to a fix card", () => {
    expect(canRevert(m({ state: "merged", mergedSha: "abc" }))).toBe(true);
    expect(canRevert(m({ state: "merged", reason: REVERT_NEEDS_CARD }))).toBe(false);
    expect(canRevert(m({ state: "reverted" }))).toBe(false);
    expect(canRevert(null)).toBe(false);
  });

  test("queue count", () => {
    expect(["queued", "merging", "waiting"].every((state) => inMergeQueue(m({ state: state as CardMerge["state"] })))).toBe(true);
    expect(inMergeQueue(m({ state: "merged" }))).toBe(false);
    expect(inMergeQueue(null)).toBe(false);
    expect(mergeQueueText(0)).toBeNull();
    expect(mergeQueueText(2)).toBe("merge queue 2");
  });
});

describe("AFT-561: a card in Merge can leave the queue", () => {
  test("Remove from merge queue / Mark merged and close: any card in Merge but one merging or merged", () => {
    expect(canLeaveMergeQueue("merge", null)).toBe(true);
    expect(canLeaveMergeQueue("merge", m({ state: "queued" }))).toBe(true);
    expect(canLeaveMergeQueue("merge", m({ state: "waiting" }))).toBe(true);
    expect(canLeaveMergeQueue("merge", m({ state: "failed" }))).toBe(true);
    expect(canLeaveMergeQueue("merge", m({ state: "merging" }))).toBe(false);
    expect(canLeaveMergeQueue("merge", m({ state: "merged" }))).toBe(false);
    expect(canLeaveMergeQueue("done", m({ state: "failed" }))).toBe(false);
    // AFT-581: Code Review and Test offer it from the card's menu (the server checks the base).
    expect(canMarkMergedFromMenu("review")).toBe(true);
    expect(canMarkMergedFromMenu("test")).toBe(true);
    expect(canMarkMergedFromMenu("merge")).toBe(false);
    expect(canMarkMergedFromMenu("in_progress")).toBe(true);
    expect(canMarkMergedFromMenu("done")).toBe(false);
  });
});
