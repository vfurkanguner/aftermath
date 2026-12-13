// node --test scripts/board-e2e/instructions.test.mjs
// The approving review's test instructions (owner 2026-12-09): extra specs and a repeat count.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyInstructions, INSTRUCTIONS_ENV, readInstructions, REPEAT_MAX, repeatArgs } from "./instructions.mjs";
import { grepOf, testCount } from "./select.mjs";

const spec = (name, titles) => ({ name, source: titles.map((t) => `test("${t}", async () => {});\n`).join("") });
const SPECS = [
  spec("phase-1.spec.ts", ["boots"]),
  spec("phase-13-board.spec.ts", ["drags a card", "drops a card", "reorders"]),
  spec("phase-13-other.spec.ts", ["a", "b"]),
  spec("phase-12-device.spec.ts", ["device"]),
];
const selected = (run, extra = {}) => ({ run, skipped: [], dropped: [], smoke: false, generic: [], ignored: [], max: 8, whole: [], ...extra });
const opts = { specs: SPECS, captureBrowserInstalled: true };

test("reads the board's env strictly, with the repeat inside the owner's budget", () => {
  assert.equal(readInstructions({}), null);
  assert.equal(readInstructions({ [INSTRUCTIONS_ENV]: "not json" }), null);
  assert.equal(readInstructions({ [INSTRUCTIONS_ENV]: "[]" }), null);
  assert.deepEqual(readInstructions({ [INSTRUCTIONS_ENV]: '{"specs":["e2e/a.spec.ts","e2e/a.spec.ts",3],"repeatEach":5}' }), {
    specs: ["e2e/a.spec.ts"],
    repeatEach: 5,
  });
  assert.equal(readInstructions({ [INSTRUCTIONS_ENV]: '{"repeatEach":50}' }).repeatEach, REPEAT_MAX);
  assert.equal(readInstructions({ [INSTRUCTIONS_ENV]: '{"repeatEach":0}' }).repeatEach, 1);
});

test("no instructions: the selection as it was, no repeat", () => {
  const s = selected([{ name: "phase-1.spec.ts", why: ["x"], tests: null, count: 1 }]);
  const got = applyInstructions(s, null, opts);
  assert.equal(got.selection, s);
  assert.equal(got.repeatEach, 1);
  assert.deepEqual(repeatArgs(got.repeatEach), []);
});

test("the test run applies the extra specs (whole) and the repeat count", () => {
  // The change selected one test of the board spec; the review asked for it whole, plus another.
  const s = selected([
    { name: "phase-13-board.spec.ts", why: ["changed"], tests: [{ title: "drags a card", why: ["x"] }], count: 1 },
  ]);
  const got = applyInstructions(
    s,
    { specs: ["e2e/phase-13-board.spec.ts", "phase-13-other.spec.ts", "e2e/nope.spec.ts", "e2e/phase-12-device.spec.ts"], repeatEach: 5 },
    opts,
  );
  assert.deepEqual(
    got.selection.run.map((r) => [r.name, r.tests, r.count]),
    [
      ["phase-13-board.spec.ts", null, 3],
      ["phase-13-other.spec.ts", null, 2],
    ],
  );
  assert.equal(testCount(got.selection), 5);
  // Every spec runs whole now: no grep narrows them.
  assert.equal(grepOf(got.selection), null);
  assert.deepEqual(repeatArgs(got.repeatEach), ["--repeat-each", "5"]);
  // The report says what was added, and what was not and why.
  assert.ok(got.notes.some((n) => n.includes("nope.spec.ts") && n.includes("not a spec")));
  assert.ok(got.notes.some((n) => n.includes("phase-12-device.spec.ts") && n.includes("cannot run")));
  assert.ok(got.notes.some((n) => n.includes("5 times")));
  // The input selection is left alone.
  assert.notEqual(s.run[0].tests, null);
});

test("the repeat stays within the owner's time budget: never on a whole-suite run, never past the suite's size", () => {
  const asked = { specs: ["e2e/phase-13-board.spec.ts"], repeatEach: 5 };
  const one = selected([{ name: "phase-1.spec.ts", why: ["x"], tests: null, count: 1 }]);
  // 1 + 3 tests, ×5 = 20 ≤ a 40-test suite: as asked.
  assert.equal(applyInstructions(one, asked, { ...opts, suiteTests: 40 }).repeatEach, 5);
  // A 10-test suite: 4 tests fit twice.
  const cut = applyInstructions(one, asked, { ...opts, suiteTests: 10 });
  assert.equal(cut.repeatEach, 2);
  assert.ok(cut.notes.some((n) => n.includes("asked to run the tests 5 times; ran them 2 times")));
  // The whole suite (an e2e harness change): never repeated, and the report says why.
  const whole = applyInstructions({ ...one, whole: ["the change touches the e2e harness"] }, asked, { ...opts, suiteTests: 400 });
  assert.equal(whole.repeatEach, 1);
  assert.deepEqual(repeatArgs(whole.repeatEach), []);
  assert.ok(whole.notes.some((n) => n.includes("not repeated: this run is the whole suite")));
  // The asked spec is still added whole.
  assert.ok(whole.selection.run.some((r) => r.name === "phase-13-board.spec.ts" && r.tests === null));
});

test("an extra spec never passes --max, unless the whole suite runs", () => {
  const full = selected([{ name: "phase-1.spec.ts", why: ["x"], tests: null, count: 1 }], { max: 1 });
  const capped = applyInstructions(full, { specs: ["e2e/phase-13-other.spec.ts"], repeatEach: 1 }, opts);
  assert.equal(capped.selection.run.length, 1);
  assert.ok(capped.notes.some((n) => n.includes("--max")));
  const whole = applyInstructions({ ...full, whole: ["harness"] }, { specs: ["e2e/phase-13-other.spec.ts"], repeatEach: 1 }, opts);
  assert.equal(whole.selection.run.length, 2);
  // A main batch's bisection probe (2026-12-13): every failing spec it was given runs, past --max.
  const probe = applyInstructions(full, { specs: ["e2e/phase-13-other.spec.ts"], repeatEach: 1 }, { ...opts, uncapped: true });
  assert.equal(probe.selection.run.length, 2);
  assert.ok(!probe.notes.some((n) => n.includes("--max")));
});

test("REPEAT_MAX is contracts' TEST_REPEAT_MAX (the owner's budget is one number)", () => {
  // The script cannot import the TypeScript contracts, so it reads the constant from source.
  const source = readFileSync(new URL("../../packages/contracts/src/board.ts", import.meta.url), "utf8");
  const match = /export const TEST_REPEAT_MAX = (\d+);/.exec(source);
  assert.ok(match, "TEST_REPEAT_MAX not found in packages/contracts/src/board.ts");
  assert.equal(REPEAT_MAX, Number(match[1]));
});
