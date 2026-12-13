// node --test scripts/board-e2e/rerun.test.mjs
//
// Harness 2026-12-13: a catch-up after main moved re-runs only the failed tests, plus the specs
// main's new commits select (scripts/board-e2e/rerun.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { grepOf } from "./select.mjs";
import { readRerun, rerunNote, rerunSelection, RERUN_WHY, splitTestName } from "./rerun.mjs";

const known = new Set(["phase-4.spec.ts", "phase-1.spec.ts", "phase-9.spec.ts"]);
const countOf = (_name, tests) => (tests === null ? 12 : tests.length);
const empty = { run: [], skipped: [], dropped: [], smoke: false, generic: [], ignored: [], max: 8, whole: [], suite: { specs: 3, tests: 30 } };

test("reads the board's instruction; anything unreadable is none", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(readRerun({ E2E_RERUN: JSON.stringify({ tests: ["phase-4.spec.ts › four-chats-narrow"], sinceSha: sha }) }), {
    tests: ["phase-4.spec.ts › four-chats-narrow"],
    sinceSha: sha,
  });
  assert.equal(readRerun({}), null);
  assert.equal(readRerun({ E2E_RERUN: "{" }), null);
  assert.equal(readRerun({ E2E_RERUN: JSON.stringify({ tests: [] }) }), null);
  assert.equal(readRerun({ E2E_RERUN: JSON.stringify({ tests: ["x"], sinceSha: sha }) }), null);
  assert.deepEqual(readRerun({ E2E_RERUN: JSON.stringify({ tests: ["phase-1.spec.ts › a"], sinceSha: "nope" }) }), {
    tests: ["phase-1.spec.ts › a"],
    sinceSha: null,
  });
});

test("a test name splits into its spec and its own title (describe titles skipped)", () => {
  assert.deepEqual(splitTestName("phase-4.spec.ts › chats › four-chats-narrow"), { spec: "phase-4.spec.ts", title: "four-chats-narrow" });
  assert.equal(splitTestName("four-chats-narrow"), null);
  assert.equal(splitTestName("packaging › externals"), null);
});

test("main's commits select nothing: only the failed tests run, the smoke set dropped", () => {
  const smoke = { ...empty, smoke: true, run: [{ name: "phase-1.spec.ts", why: ["smoke set (nothing else to run)"], tests: null, count: 12 }] };
  const out = rerunSelection(smoke, ["phase-4.spec.ts › four-chats-narrow", "phase-4.spec.ts › d › other"], { known, countOf });
  assert.equal(out.smoke, false);
  assert.deepEqual(out.run, [
    {
      name: "phase-4.spec.ts",
      why: [RERUN_WHY],
      tests: [
        { title: "four-chats-narrow", why: [RERUN_WHY] },
        { title: "other", why: [RERUN_WHY] },
      ],
      count: 2,
    },
  ]);
  assert.match(grepOf(out), /phase-4\\\.spec\\\.ts .*four-chats-narrow/);
});

test("main's commits' specs run beside the failed tests; a spec they run whole stays whole", () => {
  const fromMain = {
    ...empty,
    run: [
      { name: "phase-9.spec.ts", why: ["names X"], tests: [{ title: "x", why: ["names X"] }], count: 1 },
      { name: "phase-4.spec.ts", why: ["changed spec"], tests: null, count: 12 },
    ],
  };
  const out = rerunSelection(fromMain, ["phase-4.spec.ts › four-chats-narrow", "phase-9.spec.ts › y", "gone.spec.ts › z"], { known, countOf });
  assert.deepEqual(
    out.run.map((r) => [r.name, r.tests === null ? null : r.tests.map((t) => t.title), r.count]),
    [
      ["phase-9.spec.ts", ["x", "y"], 2],
      ["phase-4.spec.ts", null, 12],
    ],
  );
});

test("the note says what ran", () => {
  assert.equal(rerunNote(2, null), "Re-ran only the 2 test(s) that failed before main moved.");
  assert.equal(
    rerunNote(1, "b".repeat(40)),
    "Re-ran only the 1 test(s) that failed before main moved, and the specs main's commits since bbbbbbbbbb affect.",
  );
});
