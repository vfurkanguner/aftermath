// node --test scripts/board-e2e/
// Regression (2026-12-15, "Board tests: two tiers"): the auth URL card 94830244 (a small settings
// change) was planned as a whole-suite-slot run: "the affected tests are 94 % of the suite, mostly
// from e2e/helpers/launch.ts" (933 tests, about 3 h). A change to a shared helper that nearly every
// spec imports must not mean the whole suite on a card: the card runs a capped, prioritized subset
// within its budget (about 15 min): the specs that use the changed module first, then the smoke
// set, and the report says why. The whole suite runs on main after the merge (the main batch).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as select from "./select.mjs";

const { SMOKE_SPECS, selectionNotes, selectSpecs, testCount, wholeSuiteSlotReasons } = select;
/** The card's budget in tests (about 15 min); read through the namespace so the test runs, and fails on its assertions, without the fix. */
const CARD_TEST_BUDGET = select.CARD_TEST_BUDGET ?? 75;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const LAUNCH_SRC = `import { _electron } from "playwright";

export async function launchApp(env = {}) {
  const app = await _electron.launch({ env: { ...env, AFTERMATH_AUTH_URL: "none" } });
  return app;
}

export function otherHelper() {
  return 1;
}
`;
// The auth card's shape: one line of launchApp changed (the env every launch gets).
const LAUNCH_PATCH = `--- a/e2e/helpers/launch.ts
+++ b/e2e/helpers/launch.ts
@@ -4 +4 @@ export async function launchApp(env = {}) {
-  const app = await _electron.launch({ env });
+  const app = await _electron.launch({ env: { ...env, AFTERMATH_AUTH_URL: "none" } });
`;

/** A spec that imports the launch helper and launches the app in each of its `n` tests. */
const launchingSpec = (name, n) => ({
  name,
  source: `import { launchApp } from "./helpers/launch";\n${Array.from(
    { length: n },
    (_, i) => `test("${name} case ${i}", async () => { await launchApp(); });`,
  ).join("\n")}\n`,
});

/** 60 specs × 15 tests launch the app (900 tests), plus the smoke spec: a launch.ts change selects nearly all. */
const SPECS = [
  launchingSpec("phase-1.spec.ts", 13),
  ...Array.from({ length: 60 }, (_, i) => launchingSpec(`area-${String(i).padStart(2, "0")}.spec.ts`, 15)),
];

/**
 * A change that really affects 900 tests: the 60 area specs themselves (new, no diff: each runs
 * whole). Since "Board tests: pick specs by what actually renders the changed component" (2026-12-15),
 * a line of launchApp no longer selects every spec that launches (smoke set + the specs naming what
 * the changed lines name; `narrow.test.mjs`), so it is no longer what puts a card over its budget.
 */
const BROAD_CHANGE = SPECS.filter((s) => s.name.startsWith("area-")).map((s) => ({ path: `e2e/${s.name}`, source: s.source, patch: null }));
const broadChange = () =>
  selectSpecs({
    changed: BROAD_CHANGE,
    specs: SPECS,
    helpers: [{ name: "launch.ts", source: LAUNCH_SRC }],
    captureBrowserInstalled: true,
  });

test("a line of launchApp that every spec reaches runs the smoke set within the budget, not 913 tests", () => {
  const s = selectSpecs({
    changed: [{ path: "e2e/helpers/launch.ts", source: LAUNCH_SRC, patch: LAUNCH_PATCH }],
    specs: SPECS,
    helpers: [{ name: "launch.ts", source: LAUNCH_SRC }],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(wholeSuiteSlotReasons(s), []);
  assert.deepEqual(s.run.map((r) => [r.name, r.tests]), SMOKE_SPECS.map((name) => [name, null]));
  assert.equal(s.budget, null);
});

test("a change affecting more than the budget runs a capped subset within the card's budget, never the whole-suite slot", () => {
  const s = broadChange();
  assert.deepEqual(s.whole, [], "a card's run is never the whole suite");
  assert.deepEqual(wholeSuiteSlotReasons(s), [], "a card never takes the whole-suite slot");
  assert.ok(testCount(s) <= CARD_TEST_BUDGET, `${testCount(s)} tests, over the budget of ${CARD_TEST_BUDGET}`);
  assert.ok(testCount(s) > 0);
  // The smoke set runs, whole.
  for (const name of SMOKE_SPECS) {
    const smoke = s.run.find((r) => r.name === name);
    assert.ok(smoke !== undefined, `${name} runs`);
    assert.equal(smoke.tests, null, `${name} runs whole`);
  }
  // The rest of the run is specs the change pins (here: changed specs).
  for (const r of s.run.filter((x) => !SMOKE_SPECS.includes(x.name)))
    assert.ok(r.why.some((w) => /spec changed/.test(w)), `${r.name}: ${r.why.join("; ")}`);
  // The cut is recorded: how many tests were affected, how many ran, and which specs were left out.
  assert.equal(s.budget?.tests, CARD_TEST_BUDGET);
  assert.equal(s.budget?.affected, 60 * 15);
  assert.equal(s.budget?.ran, testCount(s));
  assert.ok((s.budget?.cut.length ?? 0) > 0);
});

test("the report says the run was cut to the budget, what ran first, and that main's whole suite covers the rest", () => {
  const notes = selectionNotes(broadChange());
  const note = notes.find((n) => n.startsWith("Over the card's test budget"));
  assert.ok(note !== undefined, notes.join("\n"));
  assert.match(note, /the affected tests are 900/);
  assert.match(note, /the specs that use the changed modules first, then the smoke set \(phase-1\.spec\.ts\)/);
  assert.match(note, /the whole suite runs on main in the next batch after the merge/);
  assert.ok(!notes.some((n) => /whole-suite slot/.test(n) && !/never/.test(n)), notes.join("\n"));
});

test("a selection within the budget is not cut and says nothing of a budget", () => {
  const s = selectSpecs({
    changed: [{ path: "e2e/helpers/launch.ts", source: LAUNCH_SRC, patch: LAUNCH_PATCH }],
    specs: SPECS.slice(0, 3),
    helpers: [{ name: "launch.ts", source: LAUNCH_SRC }],
    captureBrowserInstalled: true,
  });
  assert.equal(testCount(s), 13 + 15 + 15);
  assert.equal(s.budget, null);
  assert.ok(!selectionNotes(s).some((n) => n.startsWith("Over the card's test budget")));
});

test("specs pinned by the change (a changed spec, a helper's users) come before specs picked by name only", () => {
  const named = Array.from({ length: 10 }, (_, i) => ({
    name: `named-${i}.spec.ts`,
    source: Array.from({ length: 10 }, (_, j) => `test("n${i} ${j}", () => { getByTestId("wizard-step-panel"); });`).join("\n"),
  }));
  const s = selectSpecs({
    changed: [
      ...BROAD_CHANGE,
      { path: "apps/web/src/wizard.tsx", source: 'export const W = () => <div data-testid="wizard-step-panel" />;', patch: null },
    ],
    specs: [...SPECS, ...named.slice(0, 3)],
    helpers: [{ name: "launch.ts", source: LAUNCH_SRC }],
    captureBrowserInstalled: true,
  });
  assert.ok(testCount(s) <= CARD_TEST_BUDGET);
  assert.ok(!s.run.some((r) => r.name.startsWith("named-")), s.run.map((r) => r.name).join(", "));
});

test("the budget is about 15 min of tests; E2E_CARD_TEST_BUDGET overrides it with a positive integer only", () => {
  assert.equal(select.CARD_BUDGET_MS, 15 * 60_000);
  assert.equal(select.cardTestBudgetOf({}), CARD_TEST_BUDGET);
  assert.equal(select.cardTestBudgetOf({ E2E_CARD_TEST_BUDGET: "200" }), 200);
  for (const bad of ["", "0", "-3", "2.5", "lots"]) assert.equal(select.cardTestBudgetOf({ E2E_CARD_TEST_BUDGET: bad }), CARD_TEST_BUDGET, bad);
});

test("the nightly is never cut: every runnable test", () => {
  const s = selectSpecs({ changed: [], specs: SPECS, captureBrowserInstalled: true, nightly: true });
  assert.equal(testCount(s), 13 + 60 * 15);
  assert.equal(s.budget, null);
});

/** The repo's own specs and helpers at a commit (null: the commit is not in this clone). */
function repoAt(sha) {
  const git = (args) => execFileSync("git", ["-C", ROOT, ...args], { maxBuffer: 1 << 30 }).toString("utf8");
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
  } catch {
    return null;
  }
  const list = (dir, re) => git(["ls-tree", "-r", "--name-only", sha, "--", dir]).split("\n").filter((p) => re.test(p));
  const specPaths = list("e2e", /^e2e\/[^/]+\.spec\.ts$/);
  const helperPaths = list("e2e/helpers", /^e2e\/helpers\/[^/]+\.(ts|mts|mjs|js|cjs)$/).filter((p) => !p.endsWith(".d.mts"));
  const files = readBatch(sha, [...specPaths, ...helperPaths]);
  return {
    git,
    specs: specPaths.map((p) => ({ name: p.slice(4), source: files.get(p) ?? "" })),
    helpers: helperPaths.map((p) => ({ name: p.slice("e2e/helpers/".length), source: files.get(p) ?? "" })),
    show: (p) => readBatch(sha, [p]).get(p) ?? null,
  };
}

/** Many files of a commit in one `git cat-file --batch`: path → text (null: not in that commit). */
function readBatch(sha, paths) {
  const buf = execFileSync("git", ["-C", ROOT, "cat-file", "--batch"], {
    input: paths.map((p) => `${sha}:${p}`).join("\n") + "\n",
    maxBuffer: 1 << 30,
  });
  const out = new Map();
  let at = 0;
  for (const path of paths) {
    const nl = buf.indexOf(10, at);
    const header = buf.subarray(at, nl).toString("utf8");
    at = nl + 1;
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
      out.set(path, null);
      continue;
    }
    const size = Number(header.split(" ")[2]);
    out.set(path, buf.subarray(at, at + size).toString("utf8"));
    at += size + 1;
  }
  return out;
}

// The auth URL card's change as it reached main (its launch.ts, global-setup and settings lines).
const AUTH_BASE = "3cbc2bf171b9b90b2ab060fb3b2df3526406c2de";
const AUTH_TIP = "de65c2cd0ac065af39228446d612d1ec942cc667";

test("the auth URL card (94830244): its real change runs within the budget, not 933 tests in the whole-suite slot", (t) => {
  const repo = repoAt(AUTH_TIP);
  if (repo === null || repoAt(AUTH_BASE) === null) return t.skip("the auth card's commits are not in this clone");
  const paths = repo.git(["diff", "--name-only", AUTH_BASE, AUTH_TIP]).split("\n").filter(Boolean);
  const changed = paths.map((path) => ({
    path,
    source: repo.show(path),
    patch: repo.git(["diff", "-U0", AUTH_BASE, AUTH_TIP, "--", path]) || null,
  }));
  const s = selectSpecs({ changed, specs: repo.specs, helpers: repo.helpers, captureBrowserInstalled: true });
  assert.deepEqual(wholeSuiteSlotReasons(s), []);
  assert.ok(testCount(s) <= CARD_TEST_BUDGET, `${testCount(s)} tests`);
  assert.ok(s.run.some((r) => SMOKE_SPECS.includes(r.name)));
  assert.ok((s.budget?.affected ?? 0) > CARD_TEST_BUDGET, `affected: ${s.budget?.affected}`);
});
