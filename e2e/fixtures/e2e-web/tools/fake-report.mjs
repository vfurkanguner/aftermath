// Phase 13 (review I4b, M1, M2): a stand-in "E2E command" that writes an e2e `report-1` document
// the way a hostile or buggy suite could, then exits 1 (tests failed). Its failures carry:
// - a screenshot path that climbs out of `<output>/results` (`../../../../outside.png`; the file
//   exists, at the worktree root);
// - a real screenshot inside `results` (must be kept);
// - a symlink inside `results` pointing outside (must be refused);
// - a `.png` that is not an image (review N4: the bytes decide, not the name);
// - 58 more failures with no screenshot (only `TEST_FAILURES_KEPT_MAX` are kept);
// and a summary that under-counts its failures (`failed: 0`).
// Usage: node tools/fake-report.mjs --output <dir>
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
const results = join(output, "results");
mkdirSync(join(results, "ok"), { recursive: true });
// A one-pixel PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
writeFileSync(join(results, "ok", "shot.png"), PNG);
writeFileSync(join(results, "ok", "text.png"), "not an image\n");
writeFileSync(resolve("outside.png"), PNG);
symlinkSync(resolve("outside.png"), join(results, "link.png"));

const failure = (title, shot) => ({
  titlePath: [title],
  file: "tests/fake.e2e.ts",
  selected: true,
  status: "failed",
  attempts: [{ error: { message: `${title} failed` }, artifacts: shot === undefined ? [] : [{ kind: "screenshot", path: shot }] }],
});
const results_ = [
  failure("climbs out", "../../../../outside.png"),
  failure("kept shot", "ok/shot.png"),
  failure("linked shot", "link.png"),
  failure("not an image", "ok/text.png"),
  ...Array.from({ length: 58 }, (_, i) => failure(`plain ${i + 1}`)),
];
writeFileSync(
  join(output, "report.json"),
  JSON.stringify({
    schemaVersion: "report-1",
    run: { durationMs: 1234, results: results_, summary: { selected: results_.length, passed: 0, failed: 0 } },
  }),
);
process.exit(1);
