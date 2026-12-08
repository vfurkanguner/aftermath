import { test } from "node:test";
import assert from "node:assert/strict";
import {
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
  // An affected run reserves nothing for the main check.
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
