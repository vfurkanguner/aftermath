import { test } from "node:test";
import assert from "node:assert/strict";
import { TIME_BUDGET_REASON } from "../../e2e/helpers/stop-at.mjs";
import {
  budgetSkippedLanes,
  budgetStopped,
  globalTimeoutOf,
  incompleteNote,
  markIncomplete,
  notRunOf,
  REPORT_MARGIN_MS,
  stopAtOf,
} from "./budget.mjs";
import { toReportDocument } from "./report.mjs";

const MIN = 60_000;

test("the stop time leaves the main check's reserve and the report's margin before the deadline", () => {
  const deadline = Date.UTC(2026, 11, 8, 12, 0);
  assert.equal(stopAtOf({ deadline, reserveMs: 15 * MIN }), deadline - 15 * MIN - REPORT_MARGIN_MS);
  // A run that reserves nothing (the nightly, a probe, --no-main-check and --no-retry).
  assert.equal(stopAtOf({ deadline, reserveMs: 0 }), deadline - REPORT_MARGIN_MS);
  // No deadline (a run by hand): no stop time.
  assert.equal(stopAtOf({ deadline: Number.NaN }), null);
  assert.equal(stopAtOf({ deadline: 0 }), null);
});

test("each lane's globalTimeout is what is left; a lane after the stop time stops at once, never unlimited", () => {
  assert.equal(globalTimeoutOf(10_000, 4_000), 6_000);
  // 0 would mean no limit to Playwright: at least 1 ms.
  assert.equal(globalTimeoutOf(10_000, 10_000), 1);
  assert.equal(globalTimeoutOf(10_000, 99_000), 1);
  assert.equal(globalTimeoutOf(null), undefined);
  // 2026-12-09: a `--list` past the stop time failed on its 1 ms limit, the perf lane read
  // "unknown" and waited at its load gate until the board killed the run. A listing gets none.
  assert.equal(globalTimeoutOf(10_000, 99_000, ["test", "--list"]), undefined);
  assert.equal(globalTimeoutOf(10_000, 99_000, ["test"]), 1);
});

test("the lanes run.mjs did not start past the stop time are read from its lanes.json", () => {
  const record = {
    lanes: {
      functional: { status: "failed", exitCode: 1 },
      device: { status: "not-run", exitCode: null, reason: TIME_BUDGET_REASON },
      perf: { status: "not-run", exitCode: null, reason: TIME_BUDGET_REASON },
    },
  };
  assert.deepEqual(budgetSkippedLanes(record), ["device", "perf"]);
  assert.deepEqual(budgetSkippedLanes({ lanes: { perf: { status: "skipped", reason: "no @perf test selected" } } }), []);
  assert.deepEqual(budgetSkippedLanes(null), []);
  assert.match(incompleteNote(0, ["device", "perf"]), /lane\(s\) not started: device, perf/);
});

test("an interrupted test is not run, never a failure, whatever outcome Playwright gives it", () => {
  const lanes = [
    {
      lane: "functional",
      report: lane(
        [
          ["passed", "expected", [{ status: "passed" }]],
          ["cut mid-test", "unexpected", [{ status: "interrupted", error: { message: "Test was interrupted." } }]],
        ],
        [BUDGET_ERROR],
      ),
    },
  ];
  const marked = markIncomplete(toReportDocument(lanes).doc, lanes);
  assert.equal(marked.run.summary.failed, 0);
  assert.equal(marked.run.incomplete.notRun, 1);
  assert.equal(marked.run.results.find((r) => r.titlePath.at(-1) === "cut mid-test").status, "skipped");
});

test("AFT-559: a run cut by its budget names each step's time and the one that used the most", () => {
  const lanes = [{ lane: "functional", report: lane([["cut mid-test", "unexpected", [{ status: "interrupted" }]]], [BUDGET_ERROR]) }];
  const steps = [
    { step: "install and build", ms: 4 * 60_000 },
    { step: "the selected tests (3)", ms: 6 * 60_000 },
    { step: "phase-10-audit.spec.ts › ui-audit ×20", ms: 77 * 60_000 },
    { step: "", ms: 99 * 60_000 },
  ];
  const marked = markIncomplete(toReportDocument(lanes).doc, lanes, [], steps);
  assert.deepEqual(marked.run.incomplete.steps.map((s) => s.step), ["install and build", "the selected tests (3)", "phase-10-audit.spec.ts › ui-audit ×20"]);
  assert.equal(
    marked.notes[1],
    "Time used: install and build 4 min; the selected tests (3) 6 min; phase-10-audit.spec.ts › ui-audit ×20 77 min. Most of it: phase-10-audit.spec.ts › ui-audit ×20.",
  );
  // No steps given (an older caller): as before.
  assert.equal(markIncomplete(toReportDocument(lanes).doc, lanes).run.incomplete.steps, undefined);
});

test("a retry interrupted after a failed attempt stays a failure, with that attempt's error", () => {
  const lanes = [
    {
      lane: "functional",
      report: lane(
        [
          [
            "failed then cut",
            "unexpected",
            [
              { status: "failed", error: { message: "expect(badge).toBeVisible() failed" } },
              { status: "interrupted", error: { message: "Test was interrupted." } },
            ],
          ],
          ["timed out then cut", "unexpected", [{ status: "timedOut" }, { status: "interrupted" }]],
        ],
        [BUDGET_ERROR],
      ),
    },
  ];
  const marked = markIncomplete(toReportDocument(lanes).doc, lanes);
  const byTitle = (t) => marked.run.results.find((r) => r.titlePath.at(-1) === t);
  assert.equal(byTitle("failed then cut").status, "failed");
  assert.match(byTitle("failed then cut").attempts[0].error.message, /toBeVisible/);
  assert.equal(byTitle("timed out then cut").status, "timed-out");
  assert.equal(marked.run.summary.failed, 2);
  assert.equal(marked.run.incomplete.notRun, 0);
});

test("a budget error is dropped whatever its result's shape (a file set, or none)", () => {
  const doc = {
    notes: [],
    run: {
      results: [{ titlePath: ["run error"], file: "a.spec.ts", status: "failed", attempts: [{ error: { message: BUDGET_ERROR.message } }] }],
      summary: { selected: 1, passed: 0, failed: 1, flaky: 0 },
    },
  };
  const marked = markIncomplete(doc, []);
  assert.equal(marked.run.results.length, 0);
  assert.equal(marked.run.summary.failed, 0);
});

/** A Playwright JSON report: tests as `[title, status, results, expectedStatus]`, plus top-level errors. */
const lane = (tests, errors = []) => ({
  stats: { duration: 1_000 },
  errors,
  suites: [
    {
      title: "a.spec.ts",
      file: "a.spec.ts",
      specs: tests.map(([title, status, results, expectedStatus = "passed"]) => ({
        title,
        file: "a.spec.ts",
        tests: [{ status, expectedStatus, results }],
      })),
    },
  ],
});
const BUDGET_ERROR = { message: "\u001b[31mTimed out waiting 2520s for the test suite to run\u001b[39m" };

const stoppedLanes = () => [
  {
    lane: "functional",
    report: lane(
      [
        ["passed", "expected", [{ status: "passed" }]],
        ["failed", "unexpected", [{ status: "failed", error: { message: "boom" } }]],
        // Running at the stop time: interrupted.
        ["interrupted", "skipped", [{ status: "interrupted" }]],
        // Never started.
        ["never started", "skipped", []],
        // Skipped on purpose: not the budget's.
        ["skipped on purpose", "skipped", [{ status: "skipped" }], "skipped"],
      ],
      [BUDGET_ERROR],
    ),
  },
];

test("a lane stopped on its globalTimeout is a budget stop; other lane errors are not", () => {
  assert.equal(budgetStopped(stoppedLanes()), true);
  assert.equal(budgetStopped([{ lane: "functional", report: lane([], [{ message: "Error: global setup failed" }]) }]), false);
  assert.equal(budgetStopped([{ lane: "functional", report: lane([]) }]), false);
  assert.equal(notRunOf(stoppedLanes()), 2);
});

test("an incomplete report keeps what ran, drops the budget's lane error, and says why", () => {
  const lanes = stoppedLanes();
  const { doc } = toReportDocument(lanes, { notes: ["Ran the whole suite: the e2e harness."] });
  // Before: Playwright's budget error reads as a failure of the run.
  assert.equal(doc.run.summary.failed, 2);
  const marked = markIncomplete(doc, lanes);
  assert.deepEqual(marked.run.incomplete, { reason: "time-budget", notRun: 2 });
  // The test that ran and failed stays; the budget's error goes.
  assert.equal(marked.run.summary.failed, 1);
  assert.equal(marked.run.summary.passed, 1);
  assert.equal(marked.run.summary.selected, doc.run.summary.selected - 1);
  assert.equal(marked.run.results.some((r) => /lane error$/.test(r.titlePath[0])), false);
  assert.deepEqual(
    marked.run.results.filter((r) => r.status === "failed").map((r) => r.titlePath.at(-1)),
    ["failed"],
  );
  assert.equal(marked.notes[0], incompleteNote(2));
  assert.match(marked.notes[0], /^Incomplete: time budget\./);
  assert.match(marked.notes[0], /no round spent/);
  assert.equal(marked.notes[1], "Ran the whole suite: the e2e harness.");
});

test("another lane error stays a failure in an incomplete report", () => {
  const lanes = [
    { lane: "functional", report: lane([["never started", "skipped", []]], [BUDGET_ERROR]) },
    { lane: "device", report: lane([], [{ message: "Error: no simulator" }]) },
  ];
  const marked = markIncomplete(toReportDocument(lanes).doc, lanes);
  assert.deepEqual(
    marked.run.results.filter((r) => r.status === "failed").map((r) => r.titlePath[0]),
    ["device lane error"],
  );
  assert.equal(marked.run.summary.failed, 1);
});
