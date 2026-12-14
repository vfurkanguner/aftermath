// 2026-12-14 (precheck screenshots): a card's pre-review run (`board_run_e2e`) keeps every
// screenshot its tests saved, passing tests included, under the card's worktree
// (`.aftermath/e2e-precheck/screenshots/all/`), and names each in the tool result so the agent can
// Read it. Same checks as a failure's screenshot: a file that is not an image by its bytes is left
// out. The Test stage is not asked for them (its kept reports stay small).
//
// How this can fail (written before the code):
// - the board never tells the suite `E2E_KEEP_SCREENSHOTS=all`, so a passing test's shots are gone;
// - the shots are listed but not copied out of the suite's output dir (deleted after the run), so
//   the paths in the tool result point at nothing;
// - a text file named .png is kept as an image;
// - the Test stage is told too, and every board report carries every screenshot.
//
// The suite is a stand-in that builds its report with the adapter's own code
// (`scripts/board-e2e/report.mjs`: `toReportDocument`, `allScreenshotsOf`, `listedScreenshotName`),
// copying the specs' own shots into `results/` as `scripts/board-e2e.mjs` does. Each run's test
// title says what the suite was told, so the Test stage's report shows it was not asked.
import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { git, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { storedEvents, waitTurnEnd } from "./helpers/phase9";
import {
  detailOf,
  disposeP13,
  e2eLaunchEnv,
  makeE2eRepo,
  newP13Tracker,
  p13,
  type P13Env,
  setupP13,
  TEST_RUN_MS,
  waitColumn,
} from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const TOOL = "mcp__aftermath-board__board_run_e2e";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const BOARD_E2E_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "board-e2e");
/** The stand-in suite (written by the spec): one passing test that saved three shots of its own. */
const SHOTS_SUITE = `// Precheck screenshots stand-in suite (written by the spec): the adapter's own report code.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const { toReportDocument, allScreenshotsOf, listedScreenshotName, KEEP_SCREENSHOTS_ENV, KEEP_ALL_SCREENSHOTS, RESULTS_DIR } =
  await import(${JSON.stringify(pathToFileURL(join(BOARD_E2E_DIR, "report.mjs")).href)});
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
const results = join(output, RESULTS_DIR);
mkdirSync(results, { recursive: true });
const told = process.env[KEEP_SCREENSHOTS_ENV] ?? "unset";
const file = "tests/themes.e2e.ts";
const title = "home in every theme (screenshots: " + told + ")";
const lane = { stats: { duration: 1200 }, errors: [], suites: [{ title: file, file, specs: [
  { title, file, tests: [{ status: "expected", results: [{ status: "passed", duration: 40 }] }] },
] }] };
const { doc } = toReportDocument([{ lane: "functional", report: lane }]);
if (told === KEEP_ALL_SCREENSHOTS) {
  // The spec's own shots, where e2e/artifacts would hold them (outside results/), as its record lists them.
  const png = Buffer.from(${JSON.stringify([...PNG_MAGIC, 0, 0, 0, 13, 1, 2, 3])});
  mkdirSync(join(output, "artifacts", "themes"), { recursive: true });
  writeFileSync(join(output, "artifacts", "themes", "dark.png"), png);
  writeFileSync(join(output, "artifacts", "themes", "light.png"), png);
  writeFileSync(join(output, "artifacts", "themes", "fake.png"), "not an image");
  const records = [{ test: title, orderFile: "themes.e2e.ts", status: "passed",
    screenshots: ["artifacts/themes/dark.png", "artifacts/themes/light.png", "artifacts/themes/fake.png"] }];
  const { shots, omitted } = allScreenshotsOf(records);
  doc.screenshots = shots.map((s, i) => {
    const to = listedScreenshotName(i, s.from);
    copyFileSync(join(output, s.from), join(results, to));
    return { name: s.name, path: to };
  });
  if (omitted > 0) doc.screenshotsOmitted = omitted;
}
writeFileSync(join(output, "report.json"), JSON.stringify(doc));
process.exit(0);
`;

function makeShotsRepo(): string {
  const repo = makeE2eRepo();
  mkdirSync(join(repo, "tools"), { recursive: true });
  writeFileSync(join(repo, "tools", "shots-suite.mjs"), SHOTS_SUITE);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "screenshots stand-in suite");
  return repo;
}

const setTestSettings = async (e: P13Env, payload: Record<string, unknown>): Promise<void> => {
  const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, ...payload });
  expect(exit.ok, `SetTestSettings ${JSON.stringify(exit)}`).toBe(true);
};

/** Starts the card's implement run (the scripted `precheck` fixture) and returns its `board_run_e2e` result. */
async function precheckCard(e: P13Env, title: string): Promise<{ cardId: string; output: string; isError: boolean }> {
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await detailOf(e, c.id)).card.threadId;
        return threadId !== null;
      },
      { timeout: TEST_RUN_MS, ...POLL },
    )
    .toBe(true);
  await waitTurnEnd(e.dataDir, threadId!, undefined, TEST_RUN_MS);
  const events = storedEvents(e.dataDir, threadId!);
  const call = events.find((ev) => ev.type === "tool-call" && ev.body.name === TOOL);
  expect(call, "the card's turn called board_run_e2e").toBeDefined();
  const result = events.find((ev) => ev.type === "tool-result" && ev.body.toolCallId === call!.body.toolCallId);
  expect(result, "board_run_e2e answered").toBeDefined();
  return { cardId: c.id, output: String(result!.body.output), isError: result!.body.isError === true };
}

test("precheck-keeps-passing-test-screenshots", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupP13(tr, e2eLaunchEnv(), makeShotsRepo);
  await setTestSettings(e, { suiteUnsandboxed: true, e2eCommand: "node tools/shots-suite.mjs" });

  // The pre-review run: its passing test's shots come back by name, as files in the worktree.
  const ran = await precheckCard(e, "precheck the theme screenshots");
  expect(ran.isError, ran.output).toBe(false);
  const result = JSON.parse(ran.output) as {
    result: string;
    failed: number;
    screenshots?: { name: string; path: string }[];
    screenshotsNotKept?: number;
  };
  expect(result).toMatchObject({ result: "passed", failed: 0 });
  // The fake .png (text) is left out by its bytes: two of the three.
  expect(result.screenshots?.map((s) => s.name)).toEqual([
    "themes.e2e.ts › home in every theme (screenshots: all) › dark.png",
    "themes.e2e.ts › home in every theme (screenshots: all) › light.png",
  ]);
  expect(result.screenshotsNotKept).toBeUndefined();
  const d = await detailOf(e, ran.cardId);
  const keptRoot = `${realpathSync(d.worktree!.path)}/.aftermath/e2e-precheck/screenshots/all/`;
  for (const shot of result.screenshots ?? []) {
    // In the card's own worktree, where its agent Reads it, and a real PNG.
    expect(existsSync(shot.path), shot.path).toBe(true);
    expect(realpathSync(shot.path).startsWith(keptRoot), shot.path).toBe(true);
    expect([...readFileSync(shot.path).subarray(0, PNG_MAGIC.length)]).toEqual(PNG_MAGIC);
  }
  expect(existsSync(join(keptRoot, "2.png"))).toBe(false);

  // The Test stage is not asked: its run's test says so, and its kept report has no such folder.
  const c = await rpcCard(e.page, e.projectId, "echo theme screenshots");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo theme screenshots", "done", TEST_RUN_MS);
  const report = (await detailOf(e, c.id)).testReport! as { passed: number; reportPath?: string; results?: { title: string }[] };
  expect(report.passed).toBe(1);
  expect(report.results?.map((r) => r.title)).toEqual(["home in every theme (screenshots: unset)"]);
  expect(report.reportPath).toBeDefined();
  expect(existsSync(join(dirname(report.reportPath!), "screenshots", "all"))).toBe(false);

  evidence("precheck-keeps-passing-test-screenshots", {
    kept: result.screenshots?.length ?? 0,
    fakeLeftOut: true,
    inWorktree: true,
    testStageAsked: false,
  });
});
