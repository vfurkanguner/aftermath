// node --test scripts/board-e2e/quarantine.test.mjs
//
// Owner 2026-12-09 ("first rescue the system"): known-flaky tests are quarantined (skipped by card
// runs, run by the nightly, released after 5 clean nights), and the whole suite runs only for true
// global inputs: a shared UI component runs its screens and the UI audit, a helper its importers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyQuarantine,
  formatQuarantine,
  markQuarantined,
  mergeQuarantine,
  nightlyRelease,
  parseAutoQuarantine,
  parseQuarantine,
  quarantinedInSelection,
  quarantineGrepInvert,
  quarantineNote,
  quarantineRunNote,
  RELEASE_AFTER,
} from "./quarantine.mjs";
import { rerunnable, toHtml, toReportDocument } from "./report.mjs";
import { suiteCommand } from "./retry.mjs";
import {
  AUDIT_SPEC,
  changedTokens,
  isRelevantPath,
  overShare,
  quarantineChanges,
  renderSites,
  selectionNotes,
  selectSpecs,
  testBlocksOf,
  testCount,
} from "./select.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const Q = (spec, title) => ({ spec, title, reason: "flaky in card runs", since: "2026-12-08", link: "card:x" });
const QUARANTINE = [Q("phase-6.spec.ts", "reply-moves-back"), Q("phase-13-pipeline.spec.ts", "pipeline-switch-off")];
const SPECS = [
  { name: "phase-1.spec.ts", source: 'test("boots", () => {});' },
  {
    name: "phase-6.spec.ts",
    source: 'test("reply-moves-back", () => {});\ntest("drag-ok", () => {});\ntest("drag-two", () => {});',
  },
  {
    name: "phase-13-pipeline.spec.ts",
    source: 'test("pipeline-switch-off", () => {});\ntest("pipeline-switch-off-mid-review", () => {});',
  },
];
const sourceOf = (name) => SPECS.find((s) => s.name === name)?.source ?? "";
const titlesOf = (name) => testBlocksOf(sourceOf(name)).blocks.map((b) => b.title);
const change = (path, source = "", patch = null) => ({ path, source, patch });

// ---------------------------------------------------------------- quarantine in card runs

test("a card run skips a quarantined test: dropped from a test list, grep-inverted from a whole spec", () => {
  const selection = {
    run: [
      { name: "phase-6.spec.ts", why: ["spec changed"], tests: null, count: 3 },
      {
        name: "phase-13-pipeline.spec.ts",
        why: ["names x"],
        tests: [
          { title: "pipeline-switch-off", why: ["names x"] },
          { title: "pipeline-switch-off-mid-review", why: ["names x"] },
        ],
        count: 2,
      },
    ],
    skipped: [],
    dropped: [],
    generic: [],
    whole: [],
    max: 8,
  };
  const q = applyQuarantine(selection, QUARANTINE, { titlesOf });
  assert.deepEqual(
    q.quarantined.map((t) => `${t.spec} › ${t.title}`).sort(),
    ["phase-13-pipeline.spec.ts › pipeline-switch-off", "phase-6.spec.ts › reply-moves-back"],
  );
  // The whole spec still runs, one test fewer; the test list loses its quarantined test only.
  assert.deepEqual(q.selection.run.map((r) => [r.name, r.count, r.tests?.map((t) => t.title) ?? null]), [
    ["phase-6.spec.ts", 2, null],
    ["phase-13-pipeline.spec.ts", 1, ["pipeline-switch-off-mid-review"]],
  ]);
  // The grep-invert pins each title to its spec and to its end: a longer title is not hidden.
  const re = new RegExp(q.grepInvert);
  assert.ok(re.test("functional phase-6.spec.ts reply-moves-back"));
  assert.ok(re.test("functional phase-13-pipeline.spec.ts pipeline-switch-off @slow"));
  assert.ok(!re.test("functional phase-13-pipeline.spec.ts pipeline-switch-off-mid-review"));
  assert.ok(!re.test("functional phase-6.spec.ts drag-ok"));
  assert.ok(!re.test("functional phase-7.spec.ts reply-moves-back"), "another spec's test of the same title runs");
  // Passed to Playwright as one --grep-invert, with the perf one.
  const { args } = suiteCommand({ runMjs: "run.mjs", specs: ["phase-6.spec.ts"], grep: null, jsonDir: "/d", grepInvert: q.grepInvert });
  const inverts = args.filter((a) => a === "--grep-invert");
  assert.equal(inverts.length, 1);
  const invert = new RegExp(args[args.indexOf("--grep-invert") + 1]);
  assert.ok(invert.test("perf phase-6.spec.ts x @perf"));
  assert.ok(invert.test("functional phase-6.spec.ts reply-moves-back"));
  // The note, and the report: listed as quarantined (not run), never counted.
  assert.match(quarantineNote(q.quarantined), /^Quarantined \(not run\): 2 known-flaky test\(s\) of e2e\/quarantine\.json; the nightly run runs them: /);
  const { doc } = toReportDocument([], { quarantined: q.quarantined });
  const listed = doc.run.results.filter((r) => r.quarantined === true);
  assert.equal(listed.length, 2);
  assert.ok(listed.every((r) => r.status === "skipped" && r.selected === false));
  assert.deepEqual(doc.run.summary, { selected: 0, passed: 0, failed: 0, flaky: 0 });
  assert.match(toHtml(doc), /Quarantined \(not run; known flaky, e2e\/quarantine\.json\)/);
});

test("a spec left with no test is dropped; a run left with nothing runs the smoke set", () => {
  const selection = {
    run: [{ name: "phase-6.spec.ts", why: ["names x"], tests: [{ title: "reply-moves-back", why: ["names x"] }], count: 1 }],
    skipped: [],
    dropped: [],
    generic: [],
    whole: [],
    max: 8,
  };
  const q = applyQuarantine(selection, QUARANTINE, { titlesOf, smoke: { name: "phase-1.spec.ts", count: 1 } });
  assert.deepEqual(q.selection.run.map((r) => r.name), ["phase-1.spec.ts"]);
  assert.match(q.selection.run[0].why[0], /every selected test is quarantined/);
  // Nothing quarantined in the selected specs: the selection as it was, nothing listed.
  const none = applyQuarantine({ ...selection, run: [{ name: "phase-1.spec.ts", why: [], tests: null, count: 1 }] }, QUARANTINE, { titlesOf });
  assert.deepEqual(none.quarantined, []);
  assert.equal(none.grepInvert, null);
});

test("a change to the quarantine list runs the tests it takes off or puts on, not the ones it only edits", () => {
  const before = formatQuarantine({ releaseAfter: 5, tests: QUARANTINE });
  const after = formatQuarantine({
    releaseAfter: 5,
    tests: [{ ...QUARANTINE[1], reason: "reworded" }, Q("phase-6.spec.ts", "drag-two")],
  });
  // A -U0 diff of the two (the file has one entry per line).
  const patch = [
    "--- a/e2e/quarantine.json",
    "+++ b/e2e/quarantine.json",
    "@@ -4,2 +4,2 @@",
    ...before.split("\n").slice(3, 5).map((l) => `-${l}`),
    ...after.split("\n").slice(3, 5).map((l) => `+${l}`),
  ].join("\n");
  assert.ok(isRelevantPath("e2e/quarantine.json"));
  assert.deepEqual(
    quarantineChanges(patch, after).map((e) => `${e.spec} › ${e.title}`).sort(),
    ["phase-6.spec.ts › drag-two", "phase-6.spec.ts › reply-moves-back"],
  );
  const s = selectSpecs({ changed: [change("e2e/quarantine.json", after, patch)], specs: SPECS, captureBrowserInstalled: true });
  assert.equal(s.smoke, false);
  assert.deepEqual(s.whole, []);
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests.map((t) => t.title).sort()]),
    [["phase-6.spec.ts", ["drag-two", "reply-moves-back"]]],
  );
  assert.match(s.run[0].why[0], /quarantine list changed/);
  // No diff (a new list): every entry on it.
  assert.equal(quarantineChanges(null, after).length, 2);
});

// ---------------------------------------------------------------- the nightly

test("the nightly runs the whole suite, quarantined tests too, and reports them apart", () => {
  const s = selectSpecs({ changed: [], specs: SPECS, captureBrowserInstalled: true, nightly: true });
  assert.match(s.whole[0], /nightly run/);
  assert.deepEqual(s.run.map((r) => [r.name, r.tests]).sort(), [
    ["phase-1.spec.ts", null],
    ["phase-13-pipeline.spec.ts", null],
    ["phase-6.spec.ts", null],
  ]);
  // The night's report: a quarantined test failed, another passed, an ordinary one passed.
  const doc = {
    schemaVersion: "report-1",
    notes: [],
    run: {
      durationMs: 1,
      results: [
        { titlePath: ["reply-moves-back"], file: "e2e/phase-6.spec.ts", status: "failed", attempts: [{ error: { message: "x" } }] },
        { titlePath: ["pipeline-switch-off"], file: "e2e/phase-13-pipeline.spec.ts", status: "passed", attempts: [{}] },
        { titlePath: ["drag-ok"], file: "e2e/phase-6.spec.ts", status: "passed", attempts: [{}] },
      ],
      summary: { selected: 3, passed: 2, failed: 1, flaky: 0 },
    },
  };
  const marked = markQuarantined(doc, QUARANTINE);
  // Never counted against the night (the board reads `selected: false` as not part of the run).
  assert.deepEqual(
    { ...marked.run.summary, quarantined: undefined },
    { selected: 1, passed: 1, failed: 0, flaky: 0, quarantined: undefined },
  );
  assert.deepEqual(marked.run.summary.quarantined, { passed: 1, failed: 1, notRun: 0 });
  const failed = marked.run.results[0];
  assert.equal(failed.quarantined, true);
  assert.equal(failed.selected, false);
  assert.equal(rerunnable(failed), false, "a quarantined failure is neither retried nor blamed");
  assert.match(marked.notes.at(-1), /^Quarantined tests \(run apart, never counted against the run\): 1 passed, 1 failed\. Failed: phase-6\.spec\.ts › reply-moves-back\.$/);
  const html = toHtml(marked);
  assert.match(html, /Quarantined \(run apart; never counted\)/);
  assert.doesNotMatch(html.split("<h2>Failures</h2>")[1]?.split("<h2>")[0] ?? "", /reply-moves-back/);
});

// ---------------------------------------------------------------- automatic quarantine (2026-12-13)

test("the board's automatic list: well-formed entries kept, merged after the file's, never twice", () => {
  const raw = JSON.stringify([
    { spec: "phase-6.spec.ts", title: "drag-ok", reason: "flaky on 2 branches within 24 h", since: "2026-12-13", runIds: ["r1", "r2"] },
    { spec: "phase-6.spec.ts", title: "reply-moves-back", reason: "auto", since: "2026-12-13" },
    { spec: "e2e/x.spec.ts", title: "path, not a file name" },
    { spec: "phase-1.spec.ts" },
  ]);
  const auto = parseAutoQuarantine(raw);
  assert.equal(auto.error, null);
  assert.deepEqual(auto.tests.map((t) => [t.title, t.source, t.runIds]), [
    ["drag-ok", "auto", ["r1", "r2"]],
    ["reply-moves-back", "auto", []],
  ]);
  const merged = mergeQuarantine(QUARANTINE, auto.tests);
  assert.deepEqual(merged.map((t) => `${t.spec} › ${t.title}`), [
    "phase-6.spec.ts › reply-moves-back",
    "phase-13-pipeline.spec.ts › pipeline-switch-off",
    "phase-6.spec.ts › drag-ok",
  ]);
  assert.equal(merged[0].reason, "flaky in card runs", "the checked-in entry keeps its reason");
  assert.deepEqual(parseAutoQuarantine(undefined), { tests: [], error: null });
  assert.match(parseAutoQuarantine("{nope").error, /not JSON/);
  assert.match(parseAutoQuarantine("{}").error, /not a list/);
});

test("a card run runs its quarantined tests; a failure there never blocks the card, and the report lists the reasons", () => {
  const auto = parseAutoQuarantine(
    JSON.stringify([{ spec: "phase-6.spec.ts", title: "drag-ok", reason: "failed on main, passed when re-run", since: "2026-12-13", runIds: ["n1"] }]),
  ).tests;
  const list = mergeQuarantine(QUARANTINE, auto);
  const selection = quarantinedInSelection(
    { whole: [], skipped: [], run: [{ name: "phase-6.spec.ts", why: ["x"], tests: null, count: 2 }] },
    list,
    { titlesOf: () => ["reply-moves-back", "drag-ok"] },
  );
  assert.deepEqual(selection.run.map((r) => [r.name, r.count]), [["phase-6.spec.ts", 2]], "nothing is dropped");
  assert.deepEqual(selection.quarantined.map((q) => q.title), ["reply-moves-back", "drag-ok"]);
  assert.match(quarantineRunNote(selection.quarantined), /^Quarantined \(run, never block the card\): 2 known-flaky test\(s\): .*drag-ok \(failed on main, passed when re-run, since 2026-12-13\)/);
  const doc = {
    schemaVersion: "report-1",
    notes: [],
    run: {
      durationMs: 1,
      results: [
        { titlePath: ["reply-moves-back"], file: "e2e/phase-6.spec.ts", status: "passed", attempts: [{}] },
        { titlePath: ["drag-ok"], file: "e2e/phase-6.spec.ts", status: "failed", attempts: [{ error: { message: "x" } }] },
      ],
      summary: { selected: 2, passed: 1, failed: 1, flaky: 0 },
    },
  };
  const marked = markQuarantined(doc, list);
  assert.equal(marked.run.summary.failed, 0, "the quarantined failure does not fail the run");
  assert.equal(marked.run.results[1].quarantineReason, "failed on main, passed when re-run");
  assert.deepEqual(
    marked.quarantine.map((q) => [q.name, q.source, q.status, q.runIds]),
    [
      ["phase-6.spec.ts › reply-moves-back", "file", "passed", []],
      ["phase-13-pipeline.spec.ts › pipeline-switch-off", "file", "not-run", []],
      ["phase-6.spec.ts › drag-ok", "auto", "failed", ["n1"]],
    ],
  );
});

test("a quarantined test leaves the list after 5 clean nightly runs in a row", () => {
  const passed = (title, file) => [{ titlePath: [title], file, status: "passed" }];
  const night = (state, results) => nightlyRelease(QUARANTINE, state, results, { now: "2026-12-10T03:00:00Z" });
  let state = {};
  for (let n = 1; n < RELEASE_AFTER; n++) {
    const r = night(state, passed("reply-moves-back", "e2e/phase-6.spec.ts"));
    assert.deepEqual(r.released, [], `night ${n}`);
    assert.equal(r.tests.length, 2);
    state = r.state;
    assert.equal(state["phase-6.spec.ts › reply-moves-back"].clean, n);
    // Not run that night: its count stays where it was.
    assert.equal(state["phase-13-pipeline.spec.ts › pipeline-switch-off"].clean, 0);
  }
  const fifth = night(state, passed("reply-moves-back", "e2e/phase-6.spec.ts"));
  assert.deepEqual(fifth.released.map((t) => t.title), ["reply-moves-back"]);
  assert.deepEqual(fifth.tests.map((t) => t.title), ["pipeline-switch-off"]);
  // Its count is kept while the (committed) list still has it: the nightly's own copy of the
  // shrunk list is lost with its worktree, so the next clean night releases it again, never from 0.
  assert.equal(fifth.state["phase-6.spec.ts › reply-moves-back"].clean, RELEASE_AFTER);
  assert.match(fifth.notes[0], /^Released from quarantine after 5 clean nightly runs: phase-6\.spec\.ts › reply-moves-back/);
  assert.match(fifth.notes[0], /Remove it from e2e\/quarantine\.json on main and commit/);
  const sixth = night(fifth.state, passed("reply-moves-back", "e2e/phase-6.spec.ts"));
  assert.deepEqual(sixth.released.map((t) => t.title), ["reply-moves-back"]);
  assert.equal(sixth.state["phase-6.spec.ts › reply-moves-back"].clean, RELEASE_AFTER + 1);
  // Once the committed list drops it, it leaves the counts.
  const dropped = nightlyRelease([QUARANTINE[1]], sixth.state, [], { now: "2026-12-11T03:00:00Z" });
  assert.equal(dropped.state["phase-6.spec.ts › reply-moves-back"], undefined);
  // A failure or a flaky pass starts the count again.
  const four = { "phase-6.spec.ts › reply-moves-back": { clean: 4 } };
  for (const status of ["failed", "timed-out", "flaky"]) {
    const r = night(four, [{ titlePath: ["reply-moves-back"], file: "phase-6.spec.ts", status }]);
    assert.deepEqual(r.released, [], status);
    assert.equal(r.state["phase-6.spec.ts › reply-moves-back"].clean, 0, status);
  }
  // As markQuarantined leaves it (selected: false) it still counts as run.
  const r = night(four, [{ titlePath: ["reply-moves-back"], file: "phase-6.spec.ts", status: "passed", selected: false, quarantined: true }]);
  assert.equal(r.released.length, 1);
});

// ---------------------------------------------------------------- the checked-in list

test("e2e/quarantine.json: valid, every entry names a test of its spec, in its canonical form", () => {
  const text = readFileSync(join(root, "e2e", "quarantine.json"), "utf8");
  const q = parseQuarantine(text);
  assert.ok(q.tests.length >= 17);
  assert.equal(q.releaseAfter, RELEASE_AFTER);
  for (const t of q.tests) {
    const source = readFileSync(join(root, "e2e", t.spec), "utf8");
    assert.ok(testBlocksOf(source).blocks.some((b) => b.title === t.title), `${t.spec} › ${t.title} is a test`);
  }
  // A nightly release rewrites only the released lines.
  assert.equal(formatQuarantine(q.doc), text);
  assert.equal(formatQuarantine(q.doc, q.tests.slice(1)), text.replace(/^ {4}\{[^\n]*\n/m, ""));
  // Malformed lists stop the run.
  assert.throws(() => parseQuarantine('{"tests":[{"spec":"a.spec.ts","title":"t"}]}'), /reason/);
  assert.throws(() => parseQuarantine('{"tests":[{"spec":"e2e/a.spec.ts","title":"t","reason":"r","since":"d"}]}'), /file name/);
  const dup = { spec: "a.spec.ts", title: "t", reason: "r", since: "d" };
  assert.throws(() => parseQuarantine(JSON.stringify({ tests: [dup, dup] })), /listed twice/);
  assert.equal(quarantineGrepInvert([]), null);
});

// ---------------------------------------------------------------- the narrower whole-suite trigger

const AUDIT = { name: AUDIT_SPEC, source: 'test("ui-audit", () => {});' };
const UI_SPECS = [
  AUDIT,
  { name: "phase-1.spec.ts", source: 'test("boots", () => {});' },
  { name: "phase-2.spec.ts", source: 'test("sends", () => { getByTestId("composer-send"); });\ntest("other", () => {});' },
  { name: "phase-3.spec.ts", source: 'test("approves", () => { getByTestId("plan-approve"); });' },
  { name: "phase-4.spec.ts", source: 'test("unrelated", () => { getByTestId("sidebar-row"); });' },
  { name: "phase-5.spec.ts", source: 'import { h } from "./helpers/board";\ntest("boards", () => {});' },
  { name: "phase-6.spec.ts", source: 'import { h } from "./helpers/board";\ntest("drags", () => {});' },
];
const BUTTON = 'export function Button(props) { return <button {...props} />; }\nexport { Button as PrimaryButton };';
const WEB = [
  { path: "apps/web/src/components/ui/button.tsx", source: BUTTON },
  // A ui component wrapping it: its render sites count as the button's.
  {
    path: "apps/web/src/components/ui/button-group.tsx",
    source: 'import { Button } from "./button";\nexport function GroupButton(p) { return <Button {...p} />; }',
  },
  {
    path: "apps/web/src/chat/composer.tsx",
    source:
      'import { Button } from "@/components/ui/button";\nexport const C = () => (\n  <Button\n    onClick={() => a > b}\n    data-testid="composer-send"\n  >Send</Button>\n);',
  },
  {
    path: "apps/web/src/chat/plan-card.tsx",
    source: 'import { GroupButton } from "../components/ui/button-group";\nexport const P = () => <GroupButton data-testid="plan-approve" />;',
  },
  // Renders something else with a test id: not a screen of the button.
  { path: "apps/web/src/sidebar.tsx", source: 'import { Row } from "./row";\nexport const S = () => <Row data-testid="sidebar-row" />;' },
];

test("a components/ui/button.tsx change runs its screens plus the UI audit, not the whole suite", () => {
  assert.deepEqual(
    renderSites("apps/web/src/components/ui/button.tsx", BUTTON, WEB).map((s) => [s.id, s.name, s.file]),
    [
      ["composer-send", "Button", "apps/web/src/chat/composer.tsx"],
      ["plan-approve", "GroupButton", "apps/web/src/chat/plan-card.tsx"],
    ],
  );
  const s = selectSpecs({
    changed: [change("apps/web/src/components/ui/button.tsx", BUTTON)],
    specs: UI_SPECS,
    sources: WEB,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.whole, []);
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]).sort(),
    [
      [AUDIT_SPEC, null],
      ["phase-2.spec.ts", ["sends"]],
      ["phase-3.spec.ts", ["approves"]],
    ],
  );
  const why = s.run.find((r) => r.name === "phase-2.spec.ts").tests[0].why[0];
  assert.match(why, /^renders <Button> \(components\/ui\/button\.tsx changed\) in chat\/composer\.tsx as composer-send$/);
  assert.match(s.run.find((r) => r.name === AUDIT_SPEC).why[0], /^the UI audit: shared UI component components\/ui\/button\.tsx changed$/);
  // Measured: 3 of the suite's 8 tests, with the reason per test in the notes.
  assert.equal(testCount(s), 3);
  const notes = selectionNotes(s);
  assert.match(notes[0], /^Ran only the tests this change affects: 3 of the suite's 8 tests \(38 %\), in 3 spec\(s\)/);
  assert.ok(notes.some((n) => /^Ran phase-3\.spec\.ts › approves: renders <GroupButton>/.test(n)));
});

test("a design token change runs the UI audit", () => {
  const patch = "@@ -10 +10 @@\n-  --radius-md: 6px;\n+  --radius-md: 8px;\n";
  assert.deepEqual(changedTokens(patch), ["--radius-md"]);
  const s = selectSpecs({ changed: [change("apps/web/src/styles.css", ":root{}", patch)], specs: UI_SPECS, captureBrowserInstalled: true });
  assert.deepEqual(s.run.map((r) => r.name), [AUDIT_SPEC]);
  assert.match(s.run[0].why[0], /design token\(s\) --radius-md changed in styles\.css/);
});

test("a helper change runs the specs that import it, past the name cap, never the whole suite", () => {
  const s = selectSpecs({ changed: [change("e2e/helpers/board.ts")], specs: UI_SPECS, captureBrowserInstalled: true, max: 1 });
  assert.deepEqual(s.whole, []);
  assert.deepEqual(s.run.map((r) => [r.name, r.why]).sort(), [
    ["phase-5.spec.ts", ["imports helpers/board"]],
    ["phase-6.spec.ts", ["imports helpers/board"]],
  ]);
  assert.deepEqual(s.dropped, []);
});

test("global inputs never run the whole suite on a card: affected tests, the whole suite left to main's batch", () => {
  for (const path of ["e2e/run.mjs", "e2e/playwright.config.ts", "e2e/helpers/global-setup.ts", "apps/desktop/src/main.ts"]) {
    const s = selectSpecs({ changed: [change(path)], specs: UI_SPECS, captureBrowserInstalled: true });
    assert.deepEqual(s.whole, [], path);
    assert.equal(s.deferred.length, 1, path);
    assert.ok(s.run.length < UI_SPECS.length, path);
    const note = selectionNotes(s).find((n) => n.startsWith("Not the whole suite on this card"));
    assert.ok(note !== undefined, path);
    assert.match(note, new RegExp(`\\(${path.replace(/[./]/g, "\\$&")} changed: `));
    assert.match(note, /the whole suite runs on main in the next batch after the merge\.$/);
  }
  // The batch on main (the nightly flag) still runs every spec whole.
  const batch = selectSpecs({ changed: [], specs: UI_SPECS, captureBrowserInstalled: true, nightly: true });
  assert.equal(batch.whole.length, 1);
  assert.deepEqual(batch.deferred, []);
  assert.equal(batch.run.length, UI_SPECS.length);
});

test("a selection over 60 % of the suite runs, and the report says so", () => {
  const s = selectSpecs({ changed: [change("e2e/helpers/board.ts")], specs: UI_SPECS.slice(4), captureBrowserInstalled: true });
  // 2 of the 3 tests.
  assert.ok(overShare(s));
  assert.ok(selectionNotes(s).some((n) => /^This selection is over 60 % of the suite \(67 %\): it runs as selected/.test(n)));
  const whole = selectSpecs({ changed: [], specs: UI_SPECS, captureBrowserInstalled: true, nightly: true });
  assert.equal(overShare(whole), false, "the whole suite is not 'over 60 %': it has its own reason");
});
