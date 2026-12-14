import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Option } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { precheckResultOf } from "./precheck.js";
import { decodeReport, KEEP_ALL_SCREENSHOTS, keepAllScreenshots, runSuite, type SuiteOutcome } from "./test-run.js";

/*
 * 2026-12-14 (precheck screenshots): a card's pre-review run keeps every screenshot its tests
 * saved, passing ones included, under the kept report's folder, with the failure screenshots'
 * checks (inside results/, no links, an image by its magic bytes), capped; the tool result names
 * them. The Test stage (no `keepScreenshots`) is not told and keeps none of them.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

const DOC = {
  schemaVersion: "report-1",
  run: {
    results: [{ titlePath: ["home in every theme"], file: "home-v2.spec.ts", status: "passed", attempts: [{}] }],
    summary: { selected: 1, passed: 1, failed: 0, flaky: 0 },
  },
};

/**
 * A fake suite that passes and, when told `E2E_KEEP_SCREENSHOTS=all`, lists `shots` in its report:
 * a real PNG, a text file named .png, a link to a PNG outside results/, and a `../` path.
 */
const suite = (keep: boolean): { readonly outcome: Promise<SuiteOutcome>; readonly kept: string; readonly outside: string } => {
  const root = runs.root("precheck-shots-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const outside = join(root, "outside.png");
  writeFileSync(outside, PNG);
  const script = join(root, "suite.cjs");
  writeFileSync(
    script,
    `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const results = path.join(out, "results");
fs.mkdirSync(results, { recursive: true });
const doc = ${JSON.stringify(DOC)};
fs.writeFileSync(path.join(out, "told.txt"), String(process.env.E2E_KEEP_SCREENSHOTS));
if (process.env.E2E_KEEP_SCREENSHOTS === "all") {
  fs.writeFileSync(path.join(results, "all-0.png"), Buffer.from(${JSON.stringify([...PNG])}));
  fs.writeFileSync(path.join(results, "all-1.png"), "not an image");
  fs.symlinkSync(${JSON.stringify(outside)}, path.join(results, "all-2.png"));
  doc.screenshots = [
    { name: "home-v2.spec.ts › home in every theme › dark.png", path: "all-0.png" },
    { name: "fake", path: "all-1.png" },
    { name: "link", path: "all-2.png" },
    { name: "escape", path: "../told.txt" },
    "not an entry",
  ];
  doc.screenshotsOmitted = 3;
}
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(doc));
fs.copyFileSync(path.join(out, "told.txt"), ${JSON.stringify(join(root, "told.txt"))});
process.exit(0);`,
  );
  const kept = join(root, "kept");
  const outcome = runs.run(
    runSuite({
      cwd: worktree,
      command: `'${process.execPath}' '${script}'`,
      outputRel: ".aftermath/e2e/run",
      reportDir: kept,
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
      ...(keep ? { keepScreenshots: KEEP_ALL_SCREENSHOTS } : {}),
    }),
  );
  return { outcome, kept, outside: join(root, "told.txt") };
};

test("a pre-review run keeps a passing test's screenshot, refusing fakes, links and paths out of results/", async () => {
  const run = suite(true);
  const outcome = await run.outcome;
  expect(readFileSync(run.outside, "utf8")).toBe("all");
  expect(outcome.kind).toBe("passed");
  if (outcome.kind !== "passed") return;
  const path = join(run.kept, "screenshots", "all", "0.png");
  expect(outcome.shots).toEqual({
    screenshots: [{ name: "home-v2.spec.ts › home in every theme › dark.png", path }],
    screenshotsOmitted: 3,
  });
  expect(readFileSync(path).equals(PNG)).toBe(true);
  expect(existsSync(join(run.kept, "screenshots", "all", "1.png"))).toBe(false);
  expect(existsSync(join(run.kept, "screenshots", "all", "2.png"))).toBe(false);
  // The tool result names them for the agent to Read.
  const result = precheckResultOf(outcome, 1);
  expect(result.screenshots).toEqual([{ name: "home-v2.spec.ts › home in every theme › dark.png", path }]);
  expect(result.screenshotsNotKept).toBe(3);
});

test("the Test stage is not told and keeps no passing test's screenshot", async () => {
  const run = suite(false);
  const outcome = await run.outcome;
  expect(readFileSync(run.outside, "utf8")).toBe("undefined");
  expect(outcome.kind).toBe("passed");
  if (outcome.kind !== "passed") return;
  expect(outcome.shots).toBeUndefined();
  expect(existsSync(join(run.kept, "screenshots", "all"))).toBe(false);
  expect(precheckResultOf(outcome, 1).screenshots).toBeUndefined();
});

test("the count is capped; the rest are counted", async () => {
  const root = runs.root("precheck-cap-");
  const output = join(root, "out");
  mkdirSync(join(output, "results"), { recursive: true });
  const screenshots = [0, 1, 2, 3].map((i) => {
    writeFileSync(join(output, "results", `all-${i}.png`), PNG);
    return { name: `t${i}`, path: `all-${i}.png` };
  });
  // A results/ folder that is a link elsewhere keeps nothing (review N4, as for a failure's).
  const linked = join(root, "linked");
  mkdirSync(linked);
  symlinkSync(join(output, "results"), join(linked, "results"));
  const doc = Option.getOrThrow(decodeReport(JSON.stringify({ ...DOC, screenshots })));
  const kept = await keepAllScreenshots(doc, output, join(root, "kept"), 2);
  expect(kept.screenshots.map((s) => s.name)).toEqual(["t0", "t1"]);
  expect(kept.screenshotsOmitted).toBe(2);
  expect((await keepAllScreenshots(doc, linked, join(root, "kept-linked"), 2)).screenshots).toEqual([]);
});
