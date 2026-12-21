// AFT-591: a stand-in "E2E command" shaped like Rovenue's Playwright suite. It never writes e2e's
// `report-1`; it prints its app's ERROR logs the way Playwright's `webServer` (stdout: "pipe")
// passes them through, and then, by mode:
// - `json-pass`: a passing Playwright JSON report (where the board points the JSON reporter), exit 0;
// - `json-fail`: the same with one failing test, exit 1;
// - `no-report`: only the list reporter's summary (`3 passed`), no report at all, exit 0;
// - `report-drift` (AFT-613): an e2e report.json the board cannot decode, plus a passing JSON report, exit 0;
// - `runner-error`: Playwright's own `Error: …` (its web server never came up), no report, exit 1.
// Usage: node tools/playwright-shaped.mjs <mode> --output <dir>
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const mode = process.argv[2];
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? "test-results");
mkdirSync(output, { recursive: true });

// The API under test logs its own errors; none of them is the runner's.
console.log("[WebServer] [12:00:01.123] ERROR (api): webhook job failed");
console.log('[WebServer] {"level":"ERROR","msg":"store credential missing for app"}');
console.error("2026-12-19T12:00:02.000Z ERROR store credential lookup failed");

const spec = (title, ok, error) => ({
  title,
  file: "billing.spec.ts",
  ok,
  tests: [
    {
      projectName: "chromium",
      status: ok ? "expected" : "unexpected",
      annotations: [],
      results: [{ status: ok ? "passed" : "failed", duration: 800, ...(error === undefined ? {} : { error: { message: error } }) }],
    },
  ],
});
const report = (specs) => ({
  config: { version: "1.63.0" },
  suites: [{ title: "billing.spec.ts", file: "billing.spec.ts", specs: [], suites: [{ title: "checkout", file: "billing.spec.ts", specs, suites: [] }] }],
  stats: { duration: 2400, expected: specs.filter((s) => s.ok).length, unexpected: specs.filter((s) => !s.ok).length, flaky: 0, skipped: 0 },
});
const writeJson = (doc) =>
  writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ?? join(output, "playwright-report.json"), JSON.stringify(doc));

switch (mode) {
  case "json-pass":
    writeJson(report([spec("pays with a card", true), spec("refunds", true)]));
    console.log("  2 passed (2.4s)");
    process.exit(0);
    break;
  case "json-fail":
    writeJson(report([spec("pays with a card", true), spec("refunds", false, "expect(received).toBe(expected)")]));
    console.log("  1 failed");
    console.log("  1 passed (2.4s)");
    process.exit(1);
    break;
  case "no-report":
    console.log("  3 passed (2.1s)");
    process.exit(0);
    break;
  case "report-drift":
    // AFT-613: e2e's own report.json (it names its schema) in a shape the board cannot decode, next
    // to a passing Playwright report, exit 0: the board must say so, never pass on the exit code
    // nor read the other report in its place.
    writeFileSync(join(output, "report.json"), JSON.stringify({ schemaVersion: "report-2", run: { changed: true } }));
    writeJson(report([spec("pays with a card", true)]));
    console.log("  1 passed (1.0s)");
    process.exit(0);
    break;
  case "runner-error":
    console.error("Error: Timed out waiting 240000ms from config.webServer.");
    process.exit(1);
    break;
  default:
    console.error(`playwright-shaped: unknown mode ${mode}`);
    process.exit(2);
}
