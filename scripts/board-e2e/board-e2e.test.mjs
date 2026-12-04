// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toHtml, toReportDocument } from "./report.mjs";
import {
  changedLineNumbers,
  GENERIC_SPECS,
  grepOf,
  isRelevantPath,
  SKIP_REASONS,
  selectionNotes,
  selectSpecs,
  SMOKE_SPECS,
  testBlocksOf,
  testCount,
  tokensOf,
  unrunnableReason,
} from "./select.mjs";

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

test("only paths that can select a spec are read: not artifacts, stores, unit tests or build output", () => {
  for (const p of [
    "e2e/phase-6.spec.ts",
    "e2e/helpers/phase13.ts",
    "e2e/fixtures/agent/phase-13/e2e-setup.json",
    "apps/web/src/shell/toast-host.tsx",
    "apps/web/src/styles.css",
  ]) {
    assert.equal(isRelevantPath(p), true, p);
  }
  for (const p of [
    "e2e/artifacts/phase-6/report.json",
    ".pnpm-store/v10/index/ab.json",
    "apps/web/src/board/toast-store.test.ts",
    "packages/server/dist/index.js",
    "README.md",
  ]) {
    assert.equal(isRelevantPath(p), false, p);
  }
});

// ---------------------------------------------------------------- test blocks

test("a spec's tests: titles (escaped quotes, a template's fixed prefix), lines, and the text outside", () => {
  const source = [
    'import { expect, test } from "@playwright/test";', // 1
    "const open = (page) => page.getByTestId(\"start-toast\");", // 2
    "", // 3
    'test("says \\"hi\\" (once)", async () => {', // 4
    "  const re = /\\(not a bracket/;", // 5
    '  await expect(x).toHaveText(")");', // 6
    "});", // 7
    "", // 8
    "test.describe(\"group\", () => {", // 9
    "  test(`row ${n} opens`, async () => {", // 10
    "    // a comment with a ) bracket", // 11
    "    await open(page);", // 12
    "  });", // 13
    "});", // 14
  ].join("\n");
  const { blocks, outside, serial } = testBlocksOf(source);
  assert.deepEqual(
    blocks.map((b) => [b.title, b.firstLine, b.lastLine]),
    [
      ['says "hi" (once)', 4, 7],
      ["row ", 10, 13],
    ],
  );
  assert.equal(serial, false);
  assert.deepEqual(
    outside.map((c) => [c.name, c.imports]),
    [
      [null, true],
      ["open", false],
      [null, false],
    ],
  );
  assert.equal(testBlocksOf('test.describe.configure({ mode: "serial" });').serial, true);
});

test("escapes in titles are decoded; an unclosed template expression never hangs", () => {
  assert.deepEqual(
    testBlocksOf('test("caf\\u00e9 \\x41 \\u{1F600}", () => {});').blocks.map((b) => b.title),
    ["café A 😀"],
  );
  const { blocks } = testBlocksOf("test(`a ${x(`, () => {});\ntest(\"b\", () => {});");
  assert.ok(blocks.length >= 1);
});

test("the lines a -U0 diff touches in the file now", () => {
  const patch = [
    "@@ -3,0 +4,2 @@ x",
    "+a",
    "+b",
    "@@ -10,2 +12 @@",
    "-c",
    "-d",
    "+e",
    "@@ -20 +20,0 @@",
    "-f",
  ].join("\n");
  assert.deepEqual([...changedLineNumbers(patch)].sort((a, b) => a - b), [4, 5, 12, 20]);
});

// ---------------------------------------------------------------- selection

const AGENT_TOOLS = [
  'import { x } from "./helpers/phase13";',
  'const openToast = (page) => page.getByTestId("start-toast");',
  'test("toast shows", async () => { await openToast(page); });',
  'test("toast undo", async () => { getByTestId("start-toast-undo"); });',
  'test("unrelated", async () => { getByTestId("composer"); });',
].join("\n");

const SPECS = [
  { name: "phase-1.spec.ts", source: `test("launches", () => {});\ntest("connects", () => {});` },
  { name: "phase-13-agent-tools.spec.ts", source: AGENT_TOOLS },
  {
    name: "phase-13-board-e2e.spec.ts",
    source: `import { x } from "./helpers/phase13";\ntest("toast text", () => { getByTestId("start-toast-text"); });\ntest("other", () => {});`,
  },
  { name: "phase-6.spec.ts", source: `test("host", () => { getByTestId("toast-host"); }); // not start-toasty` },
  { name: "phase-10.spec.ts", source: `const e = await setupP10();\ntest("p10", () => { getByTestId("start-toast-undo"); });` },
  { name: "phase-12-device.spec.ts", source: `test("dev", () => { getByTestId("start-toast-text"); });` },
  { name: "phase-13-perf.spec.ts", source: `test("perf", () => { getByTestId("toast-host"); });` },
  { name: "live-claude.spec.ts", source: `test("live", () => { getByTestId("toast-host"); });` },
  {
    name: "phase-14-sign-in.spec.ts",
    source: `import { b } from "./helpers/auth-browser";\ntest("sign in", () => { getByTestId("sign-in"); });`,
  },
];

const TOAST_HOST = `
export function ToastHost() {
  return <div data-testid="toast-host"><div data-testid="start-toast"><span data-testid="start-toast-text" />
  <button data-testid="start-toast-undo" /><div data-testid={\`toast-\${id}\`} /></div></div>;
}`;

const toastChange = { path: "apps/web/src/shell/toast-host.tsx", source: TOAST_HOST, patch: null };

test("a start-toast change selects the tests that name its test ids, and notes the specs it cannot run", () => {
  const s = selectSpecs({ changed: [toastChange], specs: SPECS, captureBrowserInstalled: false });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title)]),
    [
      ["phase-13-agent-tools.spec.ts", ["toast shows", "toast undo"]],
      ["phase-13-board-e2e.spec.ts", ["toast text"]],
      ["phase-6.spec.ts", ["host"]],
    ],
  );
  assert.deepEqual(s.run[0].tests, [
    { title: "toast shows", why: ["names start-toast"] },
    { title: "toast undo", why: ["names start-toast-undo"] },
  ]);
  assert.equal(testCount(s), 4);
  assert.equal(s.smoke, false);
  const skipped = Object.fromEntries(s.skipped.map((k) => [k.name, k.reason]));
  assert.deepEqual(skipped, {
    "phase-10.spec.ts": SKIP_REASONS.packaged,
    "phase-12-device.spec.ts": SKIP_REASONS.device,
    "phase-13-perf.spec.ts": SKIP_REASONS.perf,
    "live-claude.spec.ts": SKIP_REASONS.live,
  });
  const notes = selectionNotes(s);
  assert.ok(notes.includes(`Not run: phase-10.spec.ts: ${SKIP_REASONS.packaged}.`));
  assert.ok(notes.includes("Ran phase-13-agent-tools.spec.ts › toast undo: names start-toast-undo."));
});

test("one spec, several tests, one matches: only that test runs, pinned to its spec by the grep", () => {
  const s = selectSpecs({
    changed: [{ path: "apps/web/src/x.tsx", source: `<i data-testid="start-toast-undo" />`, patch: null }],
    specs: [SPECS[0], SPECS[1]],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.run, [
    {
      name: "phase-13-agent-tools.spec.ts",
      why: ["names start-toast-undo"],
      tests: [{ title: "toast undo", why: ["names start-toast-undo"] }],
      count: 1,
    },
  ]);
  const grep = new RegExp(grepOf(s));
  // Playwright's grep title: "<project> <file> <describe…> <title> <tags>".
  assert.ok(grep.test("dev phase-13-agent-tools.spec.ts toast undo"));
  assert.ok(grep.test("dev phase-13-agent-tools.spec.ts some group toast undo @tag"));
  assert.ok(!grep.test("dev phase-13-agent-tools.spec.ts toast shows"));
  assert.ok(!grep.test("dev phase-13-agent-tools.spec.ts unrelated"));
  assert.ok(!grep.test("dev phase-6.spec.ts toast undo"));
});

test("the grep escapes titles, and a spec that runs whole is matched by its file", () => {
  const selection = {
    run: [
      { name: "phase-2.spec.ts", tests: [{ title: "a (b) [c]? $1", why: [] }], count: 1 },
      { name: "phase-6.spec.ts", tests: null, count: 3 },
    ],
  };
  const grep = new RegExp(grepOf(selection));
  assert.ok(grep.test("dev phase-2.spec.ts a (b) [c]? $1"));
  assert.ok(!grep.test("dev phase-2.spec.ts a b c"));
  assert.ok(grep.test("dev phase-6.spec.ts anything"));
  assert.ok(!grep.test("dev phase-16.spec.ts anything"));
  assert.equal(grepOf({ run: [{ name: "phase-6.spec.ts", tests: null }] }), null);
});

test("a name used by a hook, or in a serial spec, runs the spec whole", () => {
  const specs = [
    {
      name: "phase-2.spec.ts",
      source: `test.beforeAll(async () => { getByTestId("start-toast"); });\ntest("a", () => {});\ntest("b", () => {});`,
    },
    {
      name: "phase-3.spec.ts",
      source: `test.describe.configure({ mode: "serial" });\ntest("a", () => { getByTestId("start-toast"); });\ntest("b", () => {});`,
    },
  ];
  const s = selectSpecs({
    changed: [{ path: "apps/web/src/x.tsx", source: `<i data-testid="start-toast" />`, patch: null }],
    specs,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests, r.count]),
    [
      ["phase-2.spec.ts", null, 2],
      ["phase-3.spec.ts", null, 2],
    ],
  );
  assert.deepEqual(s.run[1].why, ["names start-toast (serial spec)"]);
});

test("a name reached through the spec's own helpers selects the tests that call them", () => {
  const source = [
    'const COPY = "Set up e2e";',
    "const expectCopy = (d) => expect(d).toBe(COPY);",
    'test("a", () => { expectCopy(1); });',
    'test("b", () => {});',
  ].join("\n");
  const s = selectSpecs({
    changed: [{ path: "packages/contracts/src/board.ts", source: `export const COPY_X = 1;`, patch: null }],
    specs: [{ name: "phase-2.spec.ts", source: source.replaceAll("COPY", "COPY_X") }],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.run[0].tests, [{ title: "a", why: ["names COPY_X"] }]);
});

test("a whole word only: start-toast does not match start-toasty", () => {
  const s = selectSpecs({
    changed: [
      { path: "apps/web/src/x.tsx", source: `<i data-testid="start-toast" />`, patch: null },
    ],
    specs: [{ name: "phase-6.spec.ts", source: `test("a", () => "start-toasty");` }],
    captureBrowserInstalled: true,
  });
  assert.equal(s.smoke, true);
});

test("a changed spec runs the tests its diff touches; outside its tests or with no diff, the whole spec", () => {
  const source = [
    'import { x } from "./helpers/phase13";', // 1
    "", // 2
    'test("first", () => {', // 3
    "  x();", // 4
    "});", // 5
    "", // 6
    "/** The new one. */", // 7
    'test("second", () => {', // 8
    "  x();", // 9
    "});", // 10
  ].join("\n");
  const specs = [{ name: "phase-2.spec.ts", source }];
  const run = (patch) =>
    selectSpecs({
      changed: [{ path: "e2e/phase-2.spec.ts", source, patch }],
      specs,
      captureBrowserInstalled: true,
    }).run[0];
  // A new test with its blank line and doc comment: that test only.
  assert.deepEqual(run("@@ -5,0 +6,5 @@\n+\n+/** */\n+test\n+x\n+})").tests, [
    { title: "second", why: ["test changed"] },
  ]);
  assert.deepEqual(run("@@ -1 +1 @@\n-a\n+b"), {
    name: "phase-2.spec.ts",
    why: ["spec changed outside its tests"],
    tests: null,
    count: 2,
  });
  // Untracked (a new spec): no diff, the whole spec.
  assert.deepEqual(run(null).why, ["spec changed"]);
  assert.equal(run(null).tests, null);
});

test("a changed constant or function of the spec runs the tests that use it; a doc comment uses nothing", () => {
  const source = [
    'import { x } from "./helpers/phase13";', // 1
    "/** The line of `LINES_TABLE` (named in a comment only). */", // 2
    'const LINE = "Tests: the suite only";', // 3
    "const openDrawer = () => x(LINE);", // 4
    'test("first", () => { x(); });', // 5
    'test("second", () => { openDrawer(); });', // 6
    'test("third", () => { x(); });', // 7
  ].join("\n");
  const specs = [{ name: "phase-2.spec.ts", source }];
  const run = (patch) =>
    selectSpecs({ changed: [{ path: "e2e/phase-2.spec.ts", source, patch }], specs, captureBrowserInstalled: true })
      .run[0];
  // The constant changed: the test reaching it through `openDrawer`.
  assert.deepEqual(run("@@ -3 +3 @@\n-a\n+b").tests, [{ title: "second", why: ["uses changed LINE"] }]);
  // A new helper and a new test using it: that test.
  assert.deepEqual(
    run("@@ -3,0 +4 @@\n+f\n@@ -5,0 +6 @@\n+t").tests.map((t) => t.title),
    ["second"],
  );
  // A deletion inside a test, reported at a blank line of it: that test still runs.
  const spaced = source.replace('test("third", () => { x(); });', 'test("third", () => {\n\n  x();\n});');
  assert.deepEqual(
    selectSpecs({
      changed: [{ path: "e2e/phase-2.spec.ts", source: spaced, patch: "@@ -9 +8,0 @@\n-gone" }],
      specs: [{ name: "phase-2.spec.ts", source: spaced }],
      captureBrowserInstalled: true,
    }).run[0].tests,
    [{ title: "third", why: ["test changed"] }],
  );
  // The import changed: everything may change, the spec runs whole.
  assert.equal(run("@@ -1 +1 @@\n-a\n+b").tests, null);
  // A token named only in a doc comment selects no test and never runs the spec whole.
  const s = selectSpecs({
    changed: [{ path: "packages/server/src/k.ts", source: "export const LINES_TABLE = {};", patch: null }],
    specs,
    captureBrowserInstalled: true,
  });
  assert.equal(s.smoke, true);
});

test("a changed helper runs its importers whole, after a changed spec", () => {
  const s = selectSpecs({
    changed: [
      { path: "e2e/phase-6.spec.ts", source: "", patch: null },
      { path: "e2e/helpers/phase13.ts", source: "", patch: null },
    ],
    specs: SPECS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => r.name),
    ["phase-6.spec.ts", "phase-13-agent-tools.spec.ts", "phase-13-board-e2e.spec.ts"],
  );
  assert.deepEqual(s.run[1].why, ["imports helpers/phase13"]);
  assert.equal(s.run[1].tests, null);
});

test("nothing maps (docs, unit tests): the smoke set, never the whole suite", () => {
  const s = selectSpecs({
    changed: [
      { path: "README.md", source: "start-toast", patch: null },
      {
        path: "apps/web/src/board/toast-store.test.ts",
        source: `testId: "start-toast"`,
        patch: null,
      },
    ],
    specs: SPECS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => r.name),
    SMOKE_SPECS,
  );
  assert.equal(s.run[0].tests, null);
  assert.equal(s.run[0].count, 2);
  assert.equal(s.smoke, true);
  assert.deepEqual(s.ignored, ["README.md", "apps/web/src/board/toast-store.test.ts"]);
  assert.match(selectionNotes(s)[0], /smoke set/);
});

test("CSS counts only its changed lines", () => {
  const patch = [
    "--- a/apps/web/src/styles.css",
    "+++ b/apps/web/src/styles.css",
    ' [data-testid="toast-host"] {',
    '-[data-testid="start-toast"] { color: red }',
    '+[data-testid="start-toast"] { color: blue }',
  ].join("\n");
  const source = `[data-testid="toast-host"] {}\n[data-testid="start-toast"] {}\n[data-testid="sign-in"] {}`;
  assert.deepEqual(tokensOf("apps/web/src/styles.css", source, patch), ["start-toast"]);
});

test("exported names count; short ones and template test ids do not", () => {
  const source = `export const SET_UP_E2E_COPY = "x"; export function App() {} export const run = 1; <a data-testid={\`row-\${i}\`} />`;
  assert.deepEqual(tokensOf("packages/contracts/src/board.ts", source, null), ["SET_UP_E2E_COPY"]);
});

test("with a diff, only the exports whose declaration it touches count", () => {
  const source = [
    "export class CardInvalid {}", // 1
    "export const KEEP_AWAKE_COPY = {", // 2
    '  now: "x",', // 3
    "};", // 4
    "export function ToastHost() {", // 5
    "  return null;", // 6
    "}", // 7
  ].join("\n");
  assert.deepEqual(tokensOf("packages/contracts/src/board.ts", source, "@@ -3 +3 @@\n-a\n+b"), ["KEEP_AWAKE_COPY"]);
  assert.deepEqual(tokensOf("packages/contracts/src/board.ts", source, "@@ -6 +6 @@\n-a\n+b"), ["ToastHost"]);
  // A new file (no diff): every export.
  assert.deepEqual(tokensOf("packages/contracts/src/board.ts", source, null), [
    "CardInvalid",
    "KEEP_AWAKE_COPY",
    "ToastHost",
  ]);
});

test("copy strings on the changed lines count; keys, paths and markup do not", () => {
  const patch = [
    "@@ -1 +1,4 @@",
    '-const a = "Keeping the Mac awake";',
    '+const a = "Keeping the Mac awake now";',
    '+const k = "board.e2eCommand"; const p = "a/b c/d e";',
    '+const h = "<b>bold words</b>";',
  ].join("\n");
  assert.deepEqual(tokensOf("apps/web/src/power.tsx", "", patch), [
    "Keeping the Mac awake",
    "Keeping the Mac awake now",
  ]);
});

test("generic names never select: in more than GENERIC_SPECS specs, or in a shared helper", () => {
  const specs = Array.from({ length: GENERIC_SPECS + 1 }, (_, i) => ({
    name: `phase-${i + 2}.spec.ts`,
    source: `test("t", () => { getByTestId("composer"); getByTestId("CardInvalid"); });`,
  }));
  const s = selectSpecs({
    changed: [
      {
        path: "apps/web/src/composer.tsx",
        source: `<div data-testid="composer" /><i data-testid="start-toast" />`,
        patch: null,
      },
    ],
    specs: [
      ...specs.slice(0, 1),
      ...specs.slice(1),
      SPECS[0],
      { name: "phase-9.spec.ts", source: `test("x", () => { getByTestId("start-toast"); });` },
    ],
    helpers: [{ name: "board.ts", source: `export const openToast = () => byId("start-toast");` }],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.generic, [
    { token: "composer", why: `named by ${GENERIC_SPECS + 1} specs` },
    { token: "start-toast", why: "named by helpers/board.ts" },
  ]);
  assert.equal(s.smoke, true);
  assert.ok(
    selectionNotes(s).includes(
      `Too common to select by: composer (named by ${GENERIC_SPECS + 1} specs), start-toast (named by helpers/board.ts).`,
    ),
  );
});

test("a specific name still selects when generic ones are dropped", () => {
  const busy = Array.from({ length: GENERIC_SPECS + 1 }, (_, i) => ({
    name: `phase-${i + 2}.spec.ts`,
    source: `test("t", () => { CardNotFound; });`,
  }));
  const s = selectSpecs({
    changed: [
      {
        path: "packages/contracts/src/board.ts",
        source: `export class CardNotFound {}\nexport const KEEP_AWAKE_COPY = "x";`,
        patch: null,
      },
    ],
    specs: [
      ...busy,
      { name: "phase-9.spec.ts", source: `test("a", () => KEEP_AWAKE_COPY);\ntest("b", () => CardNotFound);` },
    ],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title)]),
    [["phase-9.spec.ts", ["a"]]],
  );
});

test("the cap keeps the best-ranked specs and lists the rest", () => {
  const specs = Array.from({ length: 3 }, (_, i) => ({
    name: `phase-${i + 2}.spec.ts`,
    source: `test("t", () => "start-toast"${i === 2 ? ` + "toast-host"` : ""});`,
  }));
  const s = selectSpecs({
    changed: [toastChange],
    specs,
    captureBrowserInstalled: true,
    max: 2,
  });
  assert.deepEqual(
    s.run.map((r) => r.name),
    ["phase-4.spec.ts", "phase-2.spec.ts"],
  );
  assert.equal(s.dropped.length, 1);
  assert.ok(selectionNotes(s).some((n) => n.startsWith("Not run (over the 2-spec cap)")));
});

test("unrunnable reasons", () => {
  const ok = { captureBrowserInstalled: true };
  assert.equal(
    unrunnableReason("phase-11-side-panels.spec.ts", "await setupP10()", ok),
    SKIP_REASONS.packaged,
  );
  assert.equal(unrunnableReason("phase-8-packaged.spec.ts", "", ok), SKIP_REASONS.packaged);
  assert.equal(unrunnableReason("phase-14-owner-only.spec.ts", "", ok), SKIP_REASONS.device);
  assert.equal(
    unrunnableReason("phase-14-sign-in.spec.ts", "helpers/auth-browser", {
      captureBrowserInstalled: false,
    }),
    SKIP_REASONS.captureBrowser,
  );
  assert.equal(unrunnableReason("phase-14-sign-in.spec.ts", "helpers/auth-browser", ok), null);
  assert.equal(unrunnableReason("phase-13-board-e2e.spec.ts", "", ok), null);
});

// ---------------------------------------------------------------- report

const translated = () =>
  toReportDocument(
    [
      { lane: "device", report: fixture("device.json") },
      { lane: "functional", report: fixture("functional.json") },
    ],
    {
      skipped: [{ name: "phase-10.spec.ts", reason: SKIP_REASONS.packaged }],
      notes: ["Not run: phase-10.spec.ts."],
    },
  );

test("Playwright JSON → the board's report-1 document (golden: fixtures/report.expected.json)", () => {
  const { doc } = translated();
  assert.deepEqual(doc, fixture("report.expected.json"));
});

test("report: counts, statuses, messages without ANSI, screenshots to copy", () => {
  const { doc, copies } = translated();
  assert.deepEqual(doc.run.summary, { selected: 5, passed: 1, failed: 3, flaky: 1 });
  assert.equal(doc.run.durationMs, 42035);
  const byTitle = Object.fromEntries(doc.run.results.map((r) => [r.titlePath.join(" › "), r]));
  assert.equal(byTitle["board e2e › times out"].status, "timed-out");
  assert.equal(byTitle["board e2e › skipped on this host"].status, "skipped");
  assert.equal(byTitle["board e2e › flaky once"].status, "flaky");
  const failed = byTitle["start toast undo drains"];
  assert.equal(failed.file, "phase-13-agent-tools.spec.ts");
  assert.match(
    failed.attempts[0].error.message,
    /^Error: expect\(locator\)\.toBeVisible\(\) failed\n/,
  );
  assert.deepEqual(failed.attempts[0].artifacts, [{ kind: "screenshot", path: "0.png" }]);
  assert.deepEqual(copies, [
    { from: "/repo/e2e/test-results/functional/a2/test-failed-1.png", to: "0.png" },
  ]);
  const laneError = byTitle["device lane error"];
  assert.equal(
    laneError.attempts[0].error.message,
    "Error: global setup refused: package is stale",
  );
  const notRun = doc.run.results.find((r) => r.file === "phase-10.spec.ts");
  assert.deepEqual(
    { selected: notRun.selected, status: notRun.status },
    { selected: false, status: "skipped" },
  );
});

test("a failure without a Playwright attachment takes the test's own screenshot", () => {
  const report = fixture("functional.json");
  const own = { "times out": "/repo/e2e/artifacts/phase-13/times-out.png" };
  const { doc, copies } = toReportDocument([{ lane: "functional", report }], {
    screenshotOf: (f, t) => (f === "phase-13-agent-tools.spec.ts" ? (own[t] ?? null) : null),
  });
  const timedOut = doc.run.results.find((r) => r.titlePath.at(-1) === "times out");
  assert.deepEqual(timedOut.attempts[0].artifacts, [{ kind: "screenshot", path: "1.png" }]);
  assert.deepEqual(copies[1], { from: own["times out"], to: "1.png" });
});

test("an all-passed lane: zero failed, no copies", () => {
  const report = fixture("functional.json");
  const suite = report.suites[0];
  suite.specs = suite.specs.slice(0, 1);
  suite.suites = [];
  const { doc, copies } = toReportDocument([{ lane: "functional", report }]);
  assert.deepEqual(doc.run.summary, { selected: 1, passed: 1, failed: 0, flaky: 0 });
  assert.deepEqual(copies, []);
});

test("the HTML report escapes test output and lists the selected tests", () => {
  const { doc } = toReportDocument([], { notes: ["<script>alert(1)</script>"] });
  const html = toHtml(doc, {
    selected: [
      { name: "phase-6.spec.ts", why: ["names x"], tests: [{ title: "<t>", why: ["names x"] }] },
      { name: "phase-2.spec.ts", why: ["spec changed"], tests: null },
    ],
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("<li>&lt;t&gt;: names x</li>"));
  assert.ok(html.includes("phase-2.spec.ts (whole spec): spec changed"));
});
