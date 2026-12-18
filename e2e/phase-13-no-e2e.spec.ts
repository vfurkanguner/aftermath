// AFT-563: a project with no e2e, and e2e discovered from package.json scripts.
//
// A project with no e2e at all (no e2e.config.{ts,mts,js,mjs}, no E2E command) used to send every
// normal-risk card to Test (e2e) after its review, where the run stopped with "Set up e2e for this
// project". Now a normal card's approve skips Test like a light card's (Review → Merge, or Done
// when the merge column is not in use) and its activity says "No e2e set up: Test skipped". A
// strict card still goes to Test and asks. The package.json `e2e`, `e2e:*`, `test:e2e` scripts
// (root and workspaces) are offered in the board's Tests settings and, once per project, in a
// banner on its board ("Use `…` as this project's e2e?").
//
// How this can fail (written before the code):
// - a normal card of a no-e2e project still lands in Test with `test-error` (the old stop), or
//   skips Test with no activity line saying why;
// - a strict card skips Test too (the policy's full path lost);
// - no script is found (workspaces not read), the banner never shows, or shows again after it was
//   answered (across a restart), or "Use" does not set the E2E command and folder;
// - the Tests settings do not list the scripts, or "Require e2e" is not saved;
// - a card whose own change deletes the project's e2e config (present at the card's base) skips
//   its Test: whether the project has e2e must also be read at the base, not only the worktree.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { card, makeBoardRepo, readyBoard, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, setWindowSize, sleep, UI_MS, WINDOW_WIDE } from "./helpers/phase13";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail, setBoardSettings, waitRuns } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

/** Spec copy (contracts `board.ts`). */
const COPY = {
  noE2eSkipped: "No e2e set up: Test skipped",
  setUpE2e: "Set up e2e for this project",
  reviewApprovedTest: "Review approved → Test (e2e)",
  question: (command: string) => `Use \`${command}\` as this project's e2e?`,
  requireE2e: "Require e2e",
} as const;
const PIPELINE_MS = PIPELINE_TURN_MS * 6;
const POLL = { intervals: [250, 500, 1000] };

const commit = (repo: string, message: string) => {
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { cwd: repo });
};
/** The pipeline fixtures change only `card.txt` (light by default): the policy sets the level. */
const withRisk = (e: P13Env, level: "normal" | "strict"): P13Env => {
  writeFileSync(join(e.repo, ".aftermath-risk.json"), `${JSON.stringify({ default: level })}\n`);
  commit(e.repo, `risk policy: ${level}`);
  return e;
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("no-e2e-normal-card-skips-test-review-to-merge-with-the-note", async () => {
  test.setTimeout(PIPELINE_MS);
  // The plain board repo: no e2e config, no E2E command, no package.json.
  const e = withRisk(await setupP13(tr, { ...PIPELINE_ENV, AFTERMATH_TEST_MERGE_QUEUE: "on" }), "normal");
  const settings = ((await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId })) as { value?: unknown }).value as {
    detected: string | null;
    e2eCommand: string;
    requireE2e?: boolean;
  };
  expect(settings).toMatchObject({ detected: null, e2eCommand: "", requireE2e: false });
  const title = "pipe-approve no e2e normal";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);

  // The approve skips Test: the card leaves Review for Merge (the queue may land it in Done).
  await expect
    .poll(async () => (await pipelineDetail(e, c.id)).activity.map((a) => a.text), { timeout: PIPELINE_MS, ...POLL })
    .toContain(COPY.noE2eSkipped);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: UI_MS, ...POLL }).toMatch(/^(merge|done)$/);
  const d = await pipelineDetail(e, c.id);
  expect(d.review?.report?.verdict).toBe("approve");
  const runs = d.runs.map((r) => `${r.kind}:${r.state}`);
  expect(runs).toContain("review:completed");
  expect(runs.filter((r) => r.startsWith("test:")), "no Test run").toEqual([]);
  expect(d.lastError).not.toBe(COPY.setUpE2e);
  expect(d.activity.map((a) => a.text)).not.toContain(COPY.reviewApprovedTest);

  // The drawer says why Test was skipped.
  await setWindowSize(e, WINDOW_WIDE);
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: COPY.noE2eSkipped })).toHaveCount(1, { timeout: UI_MS });
  await screenshot(e.page, "no-e2e-normal-card-skips-test-review-to-merge-with-the-note", "drawer");
  evidence("no-e2e-normal-card-skips-test-review-to-merge-with-the-note", { cardId: c.id, column: d.card.column, runs });
});

test("no-e2e-strict-card-still-goes-to-test-and-asks", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = withRisk(await setupP13(tr, PIPELINE_ENV), "strict");
  const title = "pipe-approve no e2e strict";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => (await pipelineDetail(e, c.id)).lastError, { timeout: PIPELINE_MS, ...POLL })
    .toBe(COPY.setUpE2e);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.card.badge).toBe("test-error");
  const lines = d.activity.map((a) => a.text);
  expect(lines).toContain(COPY.reviewApprovedTest);
  expect(lines).not.toContain(COPY.noE2eSkipped);
  await expect(card(e.page, title)).toHaveAttribute("data-column", "test", { timeout: UI_MS });
  await screenshot(e.page, "no-e2e-strict-card-still-goes-to-test-and-asks", "board");
  evidence("no-e2e-strict-card-still-goes-to-test-and-asks", { cardId: c.id, column: d.card.column, lastError: d.lastError });
});

test("no-e2e-normal-card-goes-to-test-when-the-owner-requires-e2e", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = withRisk(await setupP13(tr, PIPELINE_ENV), "normal");
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, requireE2e: true });
  expect(set.ok).toBe(true);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve no e2e required");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => (await pipelineDetail(e, c.id)).lastError, { timeout: PIPELINE_MS, ...POLL })
    .toBe(COPY.setUpE2e);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.activity.map((a) => a.text)).not.toContain(COPY.noE2eSkipped);
  evidence("no-e2e-normal-card-goes-to-test-when-the-owner-requires-e2e", { cardId: c.id, column: d.card.column });
});

test("no-e2e-card-that-deletes-the-config-at-its-base-still-goes-to-test", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = withRisk(await setupP13(tr, PIPELINE_ENV), "normal");
  // The project has e2e on main: an e2e.config.ts at the root (no E2E command).
  writeFileSync(join(e.repo, "e2e.config.ts"), "export default {};\n");
  commit(e.repo, "e2e config");
  const title = "pipe-approve deletes e2e config";
  // The pipeline off: the implement run ends and the card waits in Review with no review run.
  await setBoardSettings(e.page, { autoPipeline: false });
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"]);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: PIPELINE_TURN_MS, ...POLL }).toBe("review");
  // The card's change now also deletes the config (its base still has it).
  const wt = (await pipelineDetail(e, c.id)).worktree!;
  const wtConfig = join(wt.path, "e2e.config.ts");
  expect(existsSync(wtConfig)).toBe(true);
  unlinkSync(wtConfig);
  execFileSync("git", ["cat-file", "-e", `${wt.baseSha}:e2e.config.ts`], { cwd: wt.path });

  // The pipeline on, the card sent through Review again: its review approves. The base has a
  // config, so the project has e2e: the card goes to Test (which, with the config gone from the
  // worktree, asks to set e2e up), never Review → Merge.
  await setBoardSettings(e.page, { autoPipeline: true });
  await rpcMove(e.page, c.id, "backlog", 0);
  await rpcMove(e.page, c.id, "review", 0);
  await expect
    .poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: PIPELINE_MS, ...POLL })
    .toBe("test");
  const d = await pipelineDetail(e, c.id);
  expect(d.review?.report?.verdict).toBe("approve");
  const lines = d.activity.map((a) => a.text);
  expect(lines).toContain(COPY.reviewApprovedTest);
  expect(lines).not.toContain(COPY.noE2eSkipped);
  await expect(card(e.page, title)).toHaveAttribute("data-column", "test", { timeout: UI_MS });
  await screenshot(e.page, "no-e2e-card-that-deletes-the-config-at-its-base-still-goes-to-test", "board");
  evidence("no-e2e-card-that-deletes-the-config-at-its-base-still-goes-to-test", { cardId: c.id, column: d.card.column });
});

/** A board repo with package.json e2e scripts: one at the root, one in an npm workspace. */
const makeScriptsRepo = (): string => {
  const repo = makeBoardRepo();
  writeFileSync(
    join(repo, "package.json"),
    `${JSON.stringify({ name: "fx", private: true, workspaces: ["apps/*"], scripts: { test: "echo unit", "e2e:web": "echo web" } }, null, 2)}\n`,
  );
  mkdirSync(join(repo, "apps", "site"), { recursive: true });
  writeFileSync(join(repo, "apps", "site", "package.json"), `${JSON.stringify({ name: "site", scripts: { "test:e2e": "echo site" } }, null, 2)}\n`);
  commit(repo, "package.json e2e scripts");
  return repo;
};

test("e2e-scripts-from-package-json-asked-once-and-listed-in-tests-settings", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr, {}, makeScriptsRepo);
  await setWindowSize(e, WINDOW_WIDE);
  const read = async () =>
    ((await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId })) as { value?: unknown }).value as {
      e2eCommand: string;
      projectFolder: string;
      requireE2e?: boolean;
      scriptAsked?: boolean;
      scripts?: { folder: string; script: string; command: string }[];
    };
  // No lockfile: npm, with `--` so the suite's `--output` reaches the script.
  expect((await read()).scripts).toEqual([
    { folder: "", script: "e2e:web", command: "npm run e2e:web --" },
    { folder: "apps/site", script: "test:e2e", command: "npm run test:e2e --" },
  ]);

  // The board asks once about the first script.
  const banner = e.page.getByTestId("e2e-script-banner");
  await expect(banner).toBeVisible({ timeout: UI_MS });
  await expect(banner.getByTestId("e2e-script-question")).toHaveText(COPY.question("npm run e2e:web --"));
  await screenshot(e.page, "e2e-scripts-from-package-json-asked-once-and-listed-in-tests-settings", "banner");
  await banner.getByTestId("e2e-script-use").click();
  await expect(banner).toBeHidden({ timeout: UI_MS });
  await expect.poll(async () => (await read()).e2eCommand, { timeout: UI_MS, ...POLL }).toBe("npm run e2e:web --");
  expect(await read()).toMatchObject({ projectFolder: "", scriptAsked: true });

  // Answered: not asked again after a restart.
  e = await relaunchP13(tr, e);
  await expect(readyBoard(e.page, e.projectId)).toBeVisible({ timeout: UI_MS });
  await sleep(1_500);
  await expect(e.page.getByTestId("e2e-script-banner")).toHaveCount(0);

  // Tests settings: both scripts listed; Use fills the E2E command and folder; Require e2e is saved.
  await setWindowSize(e, WINDOW_WIDE);
  // Board settings › Advanced › Tests (the board's `…` menu is gone, 2026-12-19): each change saves.
  await openBoardSettings(e.page, "advanced");
  const dialog = e.page.getByTestId("board-test-settings");
  const scripts = dialog.getByTestId("test-settings-scripts");
  await expect(scripts).toContainText("npm run e2e:web --", { timeout: UI_MS });
  await expect(scripts).toContainText("apps/site: npm run test:e2e --");
  const requireE2e = dialog.getByTestId("test-settings-require-e2e");
  await expect(requireE2e).not.toBeChecked();
  await expect(dialog).toContainText(COPY.requireE2e);
  await scripts.getByTestId("test-settings-use-script").nth(1).click();
  await expect(dialog.getByTestId("test-settings-e2e-command")).toHaveValue("npm run test:e2e --");
  await expect(dialog.getByTestId("test-settings-project-folder")).toHaveValue("apps/site");
  await requireE2e.check();
  await screenshot(e.page, "e2e-scripts-from-package-json-asked-once-and-listed-in-tests-settings", "settings");
  await closeBoardSettings(e.page);
  await expect(dialog).toBeHidden({ timeout: UI_MS });
  await expect.poll(async () => (await read()).requireE2e, { timeout: UI_MS, ...POLL }).toBe(true);
  expect(await read()).toMatchObject({ e2eCommand: "npm run test:e2e --", projectFolder: "apps/site" });
  evidence("e2e-scripts-from-package-json-asked-once-and-listed-in-tests-settings", { scripts: 2, askedOnce: true, requireE2eSaved: true });
});
