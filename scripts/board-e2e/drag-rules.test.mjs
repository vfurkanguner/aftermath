// dragCard's pure rules (e2e/helpers/drag-rules.mjs): the slot the board's indicator must show,
// the aim cycle the "product drag bug?" verdict is tied to, and the missed-drop announcement.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aimCycle,
  aimOf,
  dragVerdict,
  expectedSlot,
  indicatorMatches,
  missedDrop,
  SLOT_AFTER_FRACTIONS,
  SLOT_BEFORE_FRACTIONS,
} from "../../e2e/helpers/drag-rules.mjs";

test("a toIndex past the column's cards expects the end slot, n", () => {
  assert.equal(expectedSlot(0, 3), 0);
  assert.equal(expectedSlot(3, 3), 3);
  // phase-6 passes a count read before the drag; a card may have left the column since.
  assert.equal(expectedSlot(5, 3), 3);
  assert.equal(expectedSlot(2, 0), 0);
});

test("the indicator matches the column and the clamped slot", () => {
  assert.equal(indicatorMatches({ column: "review", index: 3 }, "review", 5, 3), true);
  assert.equal(indicatorMatches({ column: "review", index: 1 }, "review", 1, 3), true);
  assert.equal(indicatorMatches({ column: "review", index: 2 }, "review", 1, 3), false);
  assert.equal(indicatorMatches({ column: "todo", index: 1 }, "review", 1, 3), false);
  assert.equal(indicatorMatches(null, "review", 0, 0), false);
});

test("no line found in the column (index null) never matches a slot, but matches 'any'", () => {
  assert.equal(indicatorMatches({ column: "review", index: null }, "review", 0, 0), false);
  assert.equal(indicatorMatches({ column: "review", index: null }, "review", "any", 2), true);
});

test("'any' only checks the column", () => {
  assert.equal(indicatorMatches({ column: "review", index: 1 }, "review", "any", 1), true);
  assert.equal(indicatorMatches({ column: "todo", index: 0 }, "review", "any", 1), false);
});

test("the aim cycle is the before-fractions for a slot before a card, below-last plus after-fractions for the end", () => {
  assert.equal(aimCycle(0, 2), SLOT_BEFORE_FRACTIONS.length);
  assert.equal(aimCycle(2, 2), SLOT_AFTER_FRACTIONS.length + 1);
  assert.equal(aimCycle(9, 2), SLOT_AFTER_FRACTIONS.length + 1);
});

test("aimOf walks each cycle: every attempt in one cycle aims differently, then repeats", () => {
  for (const [toIndex, n] of [
    [0, 3],
    [3, 3],
  ]) {
    const cycle = aimCycle(toIndex, n);
    const seen = new Set();
    for (let a = 0; a < cycle; a++) seen.add(JSON.stringify(aimOf(toIndex, n, a)));
    assert.equal(seen.size, cycle);
    assert.deepEqual(aimOf(toIndex, n, cycle), aimOf(toIndex, n, 0));
  }
  assert.deepEqual(aimOf(0, 0, 4), { kind: "empty" });
  assert.deepEqual(aimOf(3, 3, 0), { kind: "below" });
  assert.equal(aimOf(1, 3, 0).kind, "before");
  // Before card k: the centre above its middle; after the last: below it.
  for (const f of SLOT_BEFORE_FRACTIONS) assert.ok(f > 0 && f < 0.5);
  for (const f of SLOT_AFTER_FRACTIONS) assert.ok(f > 0.5 && f < 1);
});

test("the verdict needs a whole aim cycle of disagreements", () => {
  assert.equal(dragVerdict(0, 3), "");
  assert.equal(dragVerdict(2, 3), "");
  assert.equal(dragVerdict(3, 3), "product drag bug? ");
  assert.equal(dragVerdict(5, aimCycle(3, 3)), "product drag bug? ");
  // No try got as far as the indicator check: no cycle, no verdict.
  assert.equal(dragVerdict(0, 0), "");
});

test("missedDrop: this card announced into another column", () => {
  assert.equal(missedDrop("Dropped “hang d” in To do, position 1 of 2.", "hang d", "In progress"), true);
  assert.equal(missedDrop("Dropped “hang d” in To do.", "hang d", "In progress"), true);
});

test("missedDrop: the aimed column is no miss", () => {
  assert.equal(missedDrop("Dropped “hang d” in In progress, position 1 of 1.", "hang d", "In progress"), false);
  assert.equal(missedDrop("Dropped “hang d” in In progress.", "hang d", "In progress"), false);
});

test("missedDrop: another card's line or a cancel is no miss", () => {
  assert.equal(missedDrop("Dropped “hang a” in To do, position 1 of 1.", "hang d", "In progress"), false);
  assert.equal(missedDrop("Cancelled. “hang d” was dropped back.", "hang d", "In progress"), false);
});

test("missedDrop: a label that is a prefix of the announced column is still a miss", () => {
  // "Code Review" aimed at, "Code Review Queue" would not end/contain " in Code Review, " / "." exactly.
  assert.equal(missedDrop("Dropped “x” in Done, position 1 of 1.", "x", "Do"), true);
});
