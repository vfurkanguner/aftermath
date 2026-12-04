// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toHtml, toReportDocument } from "./report.mjs";
import {
  GENERIC_MAX,
  isRelevantPath,
  SKIP_REASONS,
  selectionNotes,
  selectSpecs,
  SMOKE_SPECS,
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

// ---------------------------------------------------------------- selection

const SPECS = [
  { name: "phase-1.spec.ts", source: `test("launches", () => {});` },
  {
    name: "phase-13-agent-tools.spec.ts",
    source: `import { x } from "./helpers/phase13"; getByTestId("start-toast"); getByTestId("start-toast-undo");`,
  },
  {
    name: "phase-13-board-e2e.spec.ts",
    source: `import { x } from "./helpers/phase13"; getByTestId("start-toast-text");`,
  },
  { name: "phase-6.spec.ts", source: `getByTestId("toast-host"); // not start-toasty` },
  { name: "phase-10.spec.ts", source: `const e = await setupP10(); getByTestId("start-toast");` },
  { name: "phase-12-device.spec.ts", source: `getByTestId("start-toast");` },
  { name: "phase-13-perf.spec.ts", source: `getByTestId("start-toast");` },
  { name: "live-claude.spec.ts", source: `getByTestId("start-toast");` },
  {
    name: "phase-14-sign-in.spec.ts",
    source: `import { b } from "./helpers/auth-browser"; getByTestId("sign-in");`,
  },
];

const TOAST_HOST = `
export function ToastHost() {
  return <div data-testid="toast-host"><div data-testid="start-toast"><span data-testid="start-toast-text" />
  <button data-testid="start-toast-undo" /><div data-testid={\`toast-\${id}\`} /></div></div>;
}`;

test("a start-toast change selects the specs that name its test ids, and notes the ones it cannot run", () => {
  const s = selectSpecs({
    changed: [{ path: "apps/web/src/shell/toast-host.tsx", source: TOAST_HOST, patch: null }],
    specs: SPECS,
    captureBrowserInstalled: false,
  });
  assert.deepEqual(
    s.run.map((r) => r.name),
    ["phase-13-agent-tools.spec.ts", "phase-13-board-e2e.spec.ts", "phase-6.spec.ts"],
  );
  assert.deepEqual(s.run[0].why, ["names start-toast", "names start-toast-undo"]);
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
});

test("a whole word only: start-toast does not match start-toasty", () => {
  const s = selectSpecs({
    changed: [
      { path: "apps/web/src/x.tsx", source: `<i data-testid="start-toast" />`, patch: null },
    ],
    specs: [{ name: "phase-6.spec.ts", source: "start-toasty" }],
    captureBrowserInstalled: true,
  });
  assert.equal(s.smoke, true);
});

test("a changed spec runs first; a changed helper runs its importers", () => {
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

test("a token too many specs name is ignored", () => {
  const specs = Array.from({ length: GENERIC_MAX + 1 }, (_, i) => ({
    name: `phase-${i + 2}.spec.ts`,
    source: `getByTestId("composer")`,
  }));
  const s = selectSpecs({
    changed: [
      { path: "apps/web/src/composer.tsx", source: `<div data-testid="composer" />`, patch: null },
    ],
    specs: [...specs, SPECS[0]],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.generic, ["composer"]);
  assert.equal(s.smoke, true);
});

test("the cap keeps the best-ranked specs and lists the rest", () => {
  const specs = Array.from({ length: 5 }, (_, i) => ({
    name: `phase-${i + 2}.spec.ts`,
    source: `"start-toast"${i === 4 ? ` "toast-host"` : ""}`,
  }));
  const s = selectSpecs({
    changed: [{ path: "apps/web/src/shell/toast-host.tsx", source: TOAST_HOST, patch: null }],
    specs,
    captureBrowserInstalled: true,
    max: 2,
  });
  assert.deepEqual(
    s.run.map((r) => r.name),
    ["phase-6.spec.ts", "phase-2.spec.ts"],
  );
  assert.equal(s.dropped.length, 3);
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

test("the HTML report escapes test output", () => {
  const { doc } = toReportDocument([], { notes: ["<script>alert(1)</script>"] });
  const html = toHtml(doc);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});
