// node --test scripts/board-e2e/instructions.test.mjs
// The approving review's test instructions (owner 2026-12-09): extra specs and a repeat count.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  applyInstructions,
  FLAKY_REPEAT_DEFAULT,
  FLAKY_REPEAT_MAX,
  INSTRUCTIONS_ENV,
  readInstructions,
  REPEAT_MAX,
  repeatArgs,
  repeatsCutNote,
  repeatsWithinTime,
  repeatTestsArgs,
  repeatTestsGrep,
  splitRepeatTests,
} from "./instructions.mjs";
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

// Harness 2026-12-15: a "Flaky: <spec › test>" card planned 4–5× the whole suite (the review's
// repeat applied to the whole run) and always ran out of time. Its test now runs alone, N times.
const titlesOf = (name) => (SPECS.find((s) => s.name === name)?.source ?? "").split("\n").filter(Boolean).map((l) => /test\("(.*)",/.exec(l)[1]);
const FLAKY = "phase-13-board.spec.ts › drops a card";
const flakyEnv = (extra = {}) =>
  readInstructions({ [INSTRUCTIONS_ENV]: JSON.stringify({ specs: [], repeatEach: 5, repeatTests: [FLAKY], repeatTestsEach: 20, ...extra }) });
/** What the board budgets for: the selection × its repeat, plus the flaky test's own repeats. */
const planned = (selection, repeatEach, split) => testCount(selection) * repeatEach + split.tests.length * split.each;

test("a flaky card's env: its tests and their repeat count, clamped; other cards' as before", () => {
  assert.deepEqual(flakyEnv(), { specs: [], repeatEach: 5, repeatTests: [{ spec: "phase-13-board.spec.ts", title: "drops a card" }], repeatTestsEach: 20 });
  assert.equal(flakyEnv({ repeatTestsEach: 10_000 }).repeatTestsEach, FLAKY_REPEAT_MAX);
  assert.equal(flakyEnv({ repeatTestsEach: undefined }).repeatTestsEach, FLAKY_REPEAT_DEFAULT);
  assert.equal(flakyEnv({ repeatTests: ["not a name", 3] }).repeatTests, undefined);
  assert.deepEqual(repeatTestsArgs(20), ["--repeat-each", "20", "--retries", "0", "--max-failures=1"]);
});

test("AFT-559: a flaky card's repeats stop at the first failure and fit the time left", () => {
  // One failed repeat decides the card: the run stops there (e2e/run.mjs keeps a caller's --max-failures).
  assert.ok(repeatTestsArgs(20).includes("--max-failures=1"));
  const MIN = 60_000;
  // AFT-448: ui-audit takes ~29 min; 19 more repeats in the ~55 min left fit once, not 19 times.
  assert.equal(repeatsWithinTime({ asked: 19, firstMs: 29 * MIN, leftMs: 55 * MIN }), 1);
  // A short test (AFT-447's goals-ui, ~40 s) keeps every repeat asked.
  assert.equal(repeatsWithinTime({ asked: 19, firstMs: 40_000, leftMs: 60 * MIN }), 19);
  // No time left, or a first run longer than the time left: no more repeats.
  assert.equal(repeatsWithinTime({ asked: 19, firstMs: 29 * MIN, leftMs: 20 * MIN }), 0);
  assert.equal(repeatsWithinTime({ asked: 19, firstMs: MIN, leftMs: -1 }), 0);
  // No stop time (a run by hand): every repeat asked.
  assert.equal(repeatsWithinTime({ asked: 19, firstMs: 29 * MIN, leftMs: null }), 19);
  assert.match(
    repeatsCutNote({ name: "phase-10-audit.spec.ts › ui-audit", asked: 20, ran: 2, firstMs: 29 * MIN }),
    /^Ran phase-10-audit\.spec\.ts › ui-audit 2 of the 20 times asked: one run took 29 min/,
  );
  assert.equal(repeatsCutNote({ name: "x", asked: 20, ran: 20, firstMs: MIN }), null);
});

test("a flaky card plans N×1 test plus its affected tests once, never N× the selection", () => {
  // Its change selected the flaky test, a sibling, and another spec whole; the review asked 5×.
  const s = selected([
    { name: "phase-13-board.spec.ts", why: ["changed"], tests: [{ title: "drops a card", why: ["x"] }, { title: "reorders", why: ["x"] }], count: 2 },
    { name: "phase-13-other.spec.ts", why: ["changed"], tests: null, count: 2 },
  ]);
  const instructions = flakyEnv();
  const asked = applyInstructions(s, instructions, { ...opts, suiteTests: 7 });
  assert.equal(asked.repeatEach, 1, "the review's repeat never multiplies a flaky card's selection");
  const split = splitRepeatTests(asked.selection, instructions, { ...opts, titlesOf });
  assert.deepEqual(split.tests, [{ spec: "phase-13-board.spec.ts", title: "drops a card" }]);
  assert.equal(split.each, 20);
  // The selection runs once, less the flaky test (it runs in its own repeated run).
  assert.deepEqual(
    split.selection.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null, r.count]),
    [
      ["phase-13-board.spec.ts", ["reorders"], 1],
      ["phase-13-other.spec.ts", null, 2],
    ],
  );
  assert.equal(split.grepInvert, null);
  assert.equal(planned(split.selection, asked.repeatEach, split), 3 + 20);
  // Its own run's grep picks exactly that test, pinned to its spec.
  const grep = new RegExp(repeatTestsGrep(split.tests));
  assert.ok(grep.test("functional phase-13-board.spec.ts drops a card"));
  assert.ok(!grep.test("functional phase-13-board.spec.ts drops a card twice"));
  assert.ok(!grep.test("functional phase-13-other.spec.ts drops a card"));
  assert.ok(split.notes.some((n) => n.includes("20 times on its own")));
  assert.ok(split.notes.some((n) => n.includes("only that test is repeated")));
});

test("a flaky card's spec run whole runs less its test (grep-invert); a smoke set is dropped; a gone test is said, not run", () => {
  const instructions = flakyEnv();
  const whole = selected([{ name: "phase-13-board.spec.ts", why: ["helper changed"], tests: null, count: 3 }]);
  const split = splitRepeatTests(whole, instructions, { ...opts, titlesOf });
  assert.deepEqual(split.selection.run.map((r) => [r.name, r.count]), [["phase-13-board.spec.ts", 2]]);
  assert.equal(split.grepInvert, repeatTestsGrep(split.tests));
  // Nothing else maps (only the spec changed): the smoke set gives way to the repeated test.
  const smoke = selected([{ name: "phase-1.spec.ts", why: ["smoke set"], tests: null, count: 1 }], { smoke: true });
  const alone = splitRepeatTests(smoke, instructions, { ...opts, titlesOf });
  assert.deepEqual(alone.selection.run, []);
  assert.equal(planned(alone.selection, 1, alone), 20);
  // A renamed test: a note, nothing repeated, the selection as it was.
  const gone = splitRepeatTests(whole, flakyEnv({ repeatTests: ["phase-13-board.spec.ts › renamed"] }), { ...opts, titlesOf });
  assert.deepEqual(gone.tests, []);
  assert.equal(gone.selection, whole);
  assert.ok(gone.notes.some((n) => n.includes("renamed or removed")));
  // Not a flaky card: nothing to split.
  assert.equal(splitRepeatTests(whole, { specs: [], repeatEach: 5 }, { ...opts, titlesOf }), null);
});

test("FLAKY_REPEAT_DEFAULT and FLAKY_REPEAT_MAX match the contracts'", () => {
  const source = readFileSync(new URL("../../packages/contracts/src/board.ts", import.meta.url), "utf8");
  assert.equal(FLAKY_REPEAT_DEFAULT, Number(/export const FLAKY_REPEAT_DEFAULT = (\d+);/.exec(source)?.[1]));
  assert.equal(FLAKY_REPEAT_MAX, Number(/export const FLAKY_REPEAT_MAX = (\d+);/.exec(source)?.[1]));
});

test("review 2026-12-15: a flaky card's first-run screenshots are stashed before the repeat run wipes them", async () => {
  const { stashScreenshots } = await import("./report.mjs");
  const { mkdtempSync, writeFileSync, rmSync, existsSync, copyFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "stash-"));
  try {
    const shot = join(root, "artifacts", "phase-13", "a.png");
    mkdirSync(join(root, "artifacts", "phase-13"), { recursive: true });
    writeFileSync(shot, "png");
    const fs = { copy: copyFileSync, mkdir: (d) => mkdirSync(d, { recursive: true }) };
    const stashed = stashScreenshots([{ from: shot }, { from: shot }, { from: join(root, "gone.png") }], join(root, "stash"), fs);
    // The repeat run's setup wipes the original.
    rmSync(join(root, "artifacts"), { recursive: true, force: true });
    assert.equal(stashed.size, 1);
    assert.ok(existsSync(stashed.get(shot)));
    assert.equal(stashed.get(shot).endsWith(".png"), true);
    // Nothing to stash: no dir made.
    assert.equal(stashScreenshots([], join(root, "none"), fs).size, 0);
    assert.equal(existsSync(join(root, "none")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
