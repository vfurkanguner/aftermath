import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { p14 } from "./helpers/phase14";
import { storedEvents } from "./helpers/phase9";
import { addProject, FIXTURES_DIR, makeGitRepo, realPath } from "./helpers/project";
import { openBoardViaKey, readyBoard } from "./helpers/board";
import { rawRpc } from "./helpers/observe";

/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md), on the real built app (scripted
 * agent) with a fake clock: `AFTERMATH_TEST_SCHEDULER_CLOCK_FILE` holds an offset (ms) the
 * scheduler adds to its clock on every tick, and `AFTERMATH_TEST_SCHEDULER_TICK_MS` makes it tick
 * every half second. Moving the offset is "time passing" (or the Mac waking after a sleep).
 *  - scheduled-chat-fires-on-fake-clock: a task typed in plain words (Turkish, then a preset) shows
 *    what it understood and its next 3 runs; when the clock reaches the slot, its run opens a chat
 *    that runs the prompt (placeholders filled), unattended, with a clock glyph and chip; the run
 *    is done in the history; a second tick at the same time runs nothing more.
 *  - scheduled-chat-unattended-refuses-rule-files: a scheduled chat's Write to CLAUDE.md and
 *    `.claude/` is refused without asking (the card-turn profile), an ordinary file lands; once the
 *    owner writes in the chat it is an ordinary owner chat (the flag is cleared).
 *  - scheduled-card-catches-up-once: a card task whose slots passed while "asleep" for 30 h records
 *    the older slots as missed and runs the newest once as a catch-up, which makes one To do card
 *    "Created by scheduled task".
 *  - scheduled-overlap-skips: an every-minute task (with the short-interval warning) whose run still
 *    goes skips the next slot; Run now is refused meanwhile.
 *  - scheduled-nightly-e2e-on-main (2026-12-10): the owner's "Nightly e2e" task runs the project's
 *    E2E command (a fake suite) at main's head in a clean worktree with E2E_NIGHTLY=1, no agent
 *    turn. Red opens one "main is red" To do card (Urgent; auto-pull is off here, so nothing would
 *    start it, and it waits in Needs you: review 2026-12-21); red again updates it; green records
 *    main; a night with main unchanged since green is skipped.
 *  - main-red-card-starts-at-once-and-the-held-merge-goes-once-main-is-green (harness 2026-12-14):
 *    with auto-pull on, the nightly's "main is red" card starts at once, with no owner action and
 *    never in Needs you; a queued merge holds on it, and merges once main is green again.
 *  - main-batch-bisects-to-the-merge (2026-12-13): after merges into main, with no test run queued,
 *    the whole suite runs on main once for the batch; red, it is bisected with probe runs at merge
 *    commits (the failing spec, against each merge's first parent) and the "main is red" card names
 *    the merge that broke it. Nothing is reverted. Review 2026-12-14: Board › Tests says the whole
 *    suite does not run on main until the nightly task exists; a second breakage while main stays
 *    red is bisected to the new merge (only its new failing spec); a breakage by a commit pushed
 *    straight to main blames no merge.
 */

const { screenshot, record, writeReport } = p14;

const CONNECT_MS = 20_000;
const UI_MS = 15_000;
const RUN_MS = 30_000;
const POLL = { intervals: [200, 400, 800] };

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.cleanup().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const r of roots) removeTempRoot(r);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});
test.afterAll(() => writeReport());

const setup = async (env: Record<string, string> = {}) => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const clockDir = mkdtempSync(join(tmpdir(), "aftermath-clock-"));
  dirs.push(clockDir);
  const clockFile = join(clockDir, "offset");
  writeFileSync(clockFile, "0");
  const launched = await launchApp(
    {
      AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
      AFTERMATH_TEST_SCHEDULER_CLOCK_FILE: clockFile,
      AFTERMATH_TEST_SCHEDULER_TICK_MS: "500",
      ...env,
    },
    { dataDir },
  );
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  await addProject(launched, repo);
  /** Sets the scheduler's clock to `ms` (an absolute time). */
  const setClock = (ms: number) => writeFileSync(clockFile, String(Math.round(ms - Date.now())));
  return { launched, page: launched.page, dataDir, repo: realPath(repo), projectName: basename(repo), setClock };
};

const query = <T>(dataDir: string, sql: string, ...params: Array<string | number>): T[] => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
};

type TaskRow = { id: string; next_run_at: number | null; enabled: number; cron: string | null };
const taskByTitle = (dataDir: string, title: string): TaskRow | undefined =>
  query<TaskRow>(dataDir, "SELECT id, next_run_at, enabled, cron FROM scheduled_tasks WHERE title = ?", title)[0];

type RunRow = { scheduled_for: number; trigger: string; status: string; thread_id: string | null; card_id: string | null; error: string | null };
const runsOf = (dataDir: string, taskId: string): RunRow[] =>
  query<RunRow>(
    dataDir,
    `SELECT scheduled_for, "trigger", status, thread_id, card_id, error FROM scheduled_task_runs WHERE task_id = ? ORDER BY scheduled_for DESC`,
    taskId,
  );

type ThreadFlags = { unattended: number; scheduled_task_id: string | null; sandbox: string };
const threadFlags = (dataDir: string, threadId: string): ThreadFlags | undefined =>
  query<ThreadFlags>(dataDir, "SELECT unattended, scheduled_task_id, sandbox FROM threads WHERE id = ?", threadId)[0];

/** UI 1: the one Scheduled entry, a sidebar row since UI v3, opens the dock panel of every project's tasks. */
const openScheduledPanel = async (page: Page) => {
  await page.getByTestId("sidebar").getByTestId("open-scheduled").click();
  await expect(page.getByTestId("scheduled-panel")).toBeVisible({ timeout: UI_MS });
};

/** Opens the form, fills title and prompt, and leaves it open. */
const openNewTask = async (page: Page, title: string, prompt: string) => {
  await openScheduledPanel(page);
  // One project: New task goes straight to the form.
  await page.getByTestId("scheduled-new").first().click();
  const dialog = page.getByTestId("scheduled-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("scheduled-title").fill(title);
  await dialog.getByTestId("scheduled-prompt").fill(prompt);
  return dialog;
};

const saveTask = async (page: Page, dataDir: string, title: string): Promise<TaskRow> => {
  const dialog = page.getByTestId("scheduled-dialog");
  await dialog.getByTestId("scheduled-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(page.locator('[data-testid="scheduled-row"]').filter({ hasText: title })).toBeVisible({ timeout: UI_MS });
  let task: TaskRow | undefined;
  await expect.poll(() => (task = taskByTitle(dataDir, title)) !== undefined, { timeout: UI_MS, ...POLL }).toBe(true);
  return task as TaskRow;
};

// How it could fail: the words are misread (a Turkish weekday phrase as daily), the preview shows
// nothing or different times than the server keeps; the slot never fires on the clock, fires
// twice, or its chat runs as an ordinary owner chat (not unattended, not sandboxed).
test("scheduled-chat-fires-on-fake-clock", async () => {
  test.setTimeout(120_000);
  const t = "scheduled-chat-fires-on-fake-clock";
  const { page, dataDir, projectName, setClock } = await setup();
  const dialog = await openNewTask(page, "Morning echo", "echo report for {{project}}");

  const schedule = dialog.getByTestId("scheduled-schedule");
  await schedule.fill("hafta içi her gün 09:00");
  await expect(dialog.getByTestId("scheduled-preview-words")).toHaveText("Weekdays at 09:00");
  await expect(dialog.getByTestId("scheduled-preview-runs").locator("li")).toHaveCount(3);
  await schedule.fill("every blue moon");
  await expect(dialog.getByTestId("scheduled-preview-error")).toContainText("Could not read");
  await dialog.getByTestId("scheduled-preset").filter({ hasText: "Every morning" }).click();
  await expect(schedule).toHaveValue("every day at 9:00");
  await expect(dialog.getByTestId("scheduled-preview-words")).toHaveText("Every day at 09:00");
  await screenshot(page, t, "form");

  const task = await saveTask(page, dataDir, "Morning echo");
  expect(task.cron).toBe("0 9 * * *");
  const row = page.locator(`[data-testid="scheduled-row"][data-task-id="${task.id}"]`);
  await expect(row.getByTestId("scheduled-row-when")).toContainText("Every day at 09:00");
  // Design sync 2026-12-14: the row starts with its kind's icon tile (a plain prompt: file-text), 32 px with 9 px corners.
  const tile = row.getByTestId("scheduled-row-kind");
  await expect(tile).toHaveAttribute("data-kind", "generic");
  await expect(tile.locator('[data-icon="fileText"]')).toHaveCount(1);
  expect(await tile.evaluate((el) => [el.getBoundingClientRect().width, getComputedStyle(el).borderTopLeftRadius])).toEqual([32, "9px"]);
  await screenshot(page, t, "row-kind-tile");
  expect(runsOf(dataDir, task.id)).toEqual([]);

  // The clock reaches the slot: one run, in an unattended, sandboxed chat.
  const slot = task.next_run_at as number;
  setClock(slot + 1_000);
  await expect.poll(() => runsOf(dataDir, task.id).map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["done"]);
  const run = runsOf(dataDir, task.id)[0] as RunRow;
  expect(run.trigger).toBe("schedule");
  expect(run.scheduled_for).toBe(slot);
  const threadId = run.thread_id as string;
  expect(threadFlags(dataDir, threadId)).toEqual({ unattended: 1, scheduled_task_id: task.id, sandbox: "on" });
  const said = storedEvents(dataDir, threadId)
    .filter((e) => e.type === "text-delta")
    .map((e) => String(e.body.text))
    .join("");
  expect(said).toContain(`You said: echo report for ${projectName}`);

  const threadRow = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
  await expect(threadRow.getByTestId("thread-scheduled-glyph")).toBeVisible({ timeout: UI_MS });
  await threadRow.click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
  await expect(panel.getByTestId("chat-unattended-badge")).toBeVisible({ timeout: UI_MS });
  // The chat took the dock's front: back to the Scheduled panel.
  await openScheduledPanel(page);
  await expect(row.getByTestId("scheduled-row-status")).toHaveText("Done", { timeout: UI_MS });
  await screenshot(page, t, "ran");

  // More ticks at the same time claim nothing more (exactly once per slot).
  await page.waitForTimeout(2_000);
  expect(runsOf(dataDir, task.id)).toHaveLength(1);

  // The history links the run to its chat.
  await row.getByTestId("scheduled-row-open").click();
  const edit = page.getByTestId("scheduled-dialog");
  await expect(edit.getByTestId("scheduled-history-row")).toHaveCount(1, { timeout: UI_MS });
  await expect(edit.getByTestId("scheduled-history-row").first()).toHaveAttribute("data-status", "done");
  await expect(edit.getByTestId("scheduled-history-open-chat")).toBeVisible();
  await screenshot(page, t, "history");
});

// How it could fail: the scheduled chat runs as an owner chat, so its Write to CLAUDE.md asks the
// owner (an unattended run stuck on an approval) or lands; or the owner's message leaves it
// unattended for good.
test("scheduled-chat-unattended-refuses-rule-files", async () => {
  test.setTimeout(120_000);
  const t = "scheduled-chat-unattended-refuses-rule-files";
  const { page, dataDir, repo } = await setup();
  const dialog = await openNewTask(page, "Rule writer", "sched-rulewrite");
  await dialog.getByTestId("scheduled-trigger").locator('[data-value="manual"]').click();
  const task = await saveTask(page, dataDir, "Rule writer");
  expect(task.next_run_at).toBeNull();

  const row = page.locator(`[data-testid="scheduled-row"][data-task-id="${task.id}"]`);
  await row.getByTestId("scheduled-run-now").click();
  await expect.poll(() => runsOf(dataDir, task.id).map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["done"]);
  const run = runsOf(dataDir, task.id)[0] as RunRow;
  expect(run.trigger).toBe("manual");
  const threadId = run.thread_id as string;
  const events = storedEvents(dataDir, threadId);
  expect(events.filter((e) => e.type === "approval-request")).toHaveLength(0);
  const results = events.filter((e) => e.type === "tool-result");
  expect(results.map((e) => e.body.isError === true)).toEqual([true, true, false]);
  expect(String(results[0]?.body.output)).toContain("is a rule file; rules change only in an owner chat.");
  expect(existsSync(join(repo, "CLAUDE.md"))).toBe(false);
  expect(existsSync(join(repo, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(repo, "src", "sched-ok.ts"))).toBe(true);
  await screenshot(page, t, "refused");

  // The owner writes in the chat: it is an ordinary owner chat from now on.
  const threadRow = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
  await threadRow.click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
  await expect(panel.getByTestId("chat-unattended-badge")).toBeVisible({ timeout: UI_MS });
  const composer = panel.getByTestId("composer-input");
  await composer.fill("echo thanks");
  await composer.press("Enter");
  await expect.poll(() => threadFlags(dataDir, threadId)?.unattended, { timeout: UI_MS, ...POLL }).toBe(0);
  await expect(panel.getByTestId("chat-unattended-badge")).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("chat-scheduled-badge")).toBeVisible();
  await screenshot(page, t, "attended");
});

// How it could fail: every slot missed while asleep runs (a burst of cards), or none does; or the
// card is made without saying a scheduled task made it.
test("scheduled-card-catches-up-once", async () => {
  test.setTimeout(120_000);
  const t = "scheduled-card-catches-up-once";
  const { page, dataDir, setClock } = await setup();
  const dialog = await openNewTask(page, "Hourly triage", "echo triage the inbox");
  await dialog.getByTestId("scheduled-schedule").fill("every hour");
  await expect(dialog.getByTestId("scheduled-preview-words")).toHaveText("Every hour");
  await dialog.getByTestId("scheduled-target").locator('[data-value="card"]').click();
  // Backlog: the board's auto-pull leaves it alone, so the card stays where the run put it.
  await dialog.getByTestId("scheduled-card-column").locator('[data-value="backlog"]').click();
  const task = await saveTask(page, dataDir, "Hourly triage");

  // 30 h asleep: the slots in the last 12 h are due; one runs, the rest are missed.
  const first = task.next_run_at as number;
  const wake = first + 30 * 3_600_000 + 5 * 60_000;
  setClock(wake);
  await expect.poll(() => runsOf(dataDir, task.id).some((r) => r.status === "done"), { timeout: RUN_MS, ...POLL }).toBe(true);
  const runs = runsOf(dataDir, task.id);
  const ran = runs.filter((r) => r.status === "done");
  expect(ran).toHaveLength(1);
  expect(ran[0]?.trigger).toBe("catch-up");
  expect(runs.filter((r) => r.status === "missed").length).toBeGreaterThan(1);
  const cardId = ran[0]?.card_id as string;
  const cards = query<{ column_id: string; created_by_label: string; title: string }>(
    dataDir,
    "SELECT column_id, created_by_label, title FROM cards WHERE id = ?",
    cardId,
  );
  expect(cards).toEqual([{ column_id: "backlog", created_by_label: "scheduled task “Hourly triage”", title: expect.stringMatching(/^Hourly triage \(\d{4}-\d{2}-\d{2}\)$/) }]);
  expect(query(dataDir, "SELECT id FROM cards WHERE created_by_task_run IS NOT NULL")).toHaveLength(1);

  const row = page.locator(`[data-testid="scheduled-row"][data-task-id="${task.id}"]`);
  await row.getByTestId("scheduled-row-open").click();
  const edit = page.getByTestId("scheduled-dialog");
  await expect(edit.locator('[data-testid="scheduled-history-row"][data-status="missed"]').first()).toBeVisible({ timeout: UI_MS });
  await expect(edit.locator('[data-testid="scheduled-history-row"][data-status="done"]')).toContainText("Catch-up after sleep");
  await expect(edit.getByTestId("scheduled-history-open-card")).toBeVisible();
  await screenshot(page, t, "history");
});

// How it could fail: a run starts while the previous one still runs (two agents on one task), or
// the skipped slot leaves no trace; or Run now starts a second run.
test("scheduled-overlap-skips", async () => {
  test.setTimeout(120_000);
  const t = "scheduled-overlap-skips";
  const { page, dataDir, setClock } = await setup();
  const dialog = await openNewTask(page, "Every minute", "hang forever");
  await dialog.getByTestId("scheduled-schedule").fill("every minute");
  await expect(dialog.getByTestId("scheduled-preview-short")).toBeVisible();
  const task = await saveTask(page, dataDir, "Every minute");

  const slot = task.next_run_at as number;
  setClock(slot + 1_000);
  await expect.poll(() => runsOf(dataDir, task.id).map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["running"]);
  setClock(slot + 61_000);
  await expect
    .poll(() => runsOf(dataDir, task.id).map((r) => r.status), { timeout: RUN_MS, ...POLL })
    .toEqual(["skipped-overlap", "running"]);
  const row = page.locator(`[data-testid="scheduled-row"][data-task-id="${task.id}"]`);
  await expect(row.getByTestId("scheduled-row-status")).toHaveText("Running", { timeout: UI_MS });
  await expect(row.getByTestId("scheduled-run-now")).toBeDisabled();
  await screenshot(page, t, "skipped");
});

/**
 * A fake e2e CLI for the nightly (`<suite> --output <dir>`): notes its cwd, HEAD and E2E_NIGHTLY,
 * then writes a report-1 that passes or fails `e2e/<spec>.spec.ts` as `<state>/mode` says
 * (`green`, or `red:<spec>`).
 */
const NIGHTLY_SUITE = `
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const state = process.env.FAKE_STATE;
const out = process.argv[process.argv.indexOf("--output") + 1];
const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
fs.appendFileSync(path.join(state, "runs.jsonl"), JSON.stringify({ cwd: process.cwd(), head, nightly: process.env.E2E_NIGHTLY ?? null }) + "\\n");
const mode = fs.readFileSync(path.join(state, "mode"), "utf8").trim();
const red = mode.startsWith("red:") ? mode.slice(4) : null;
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
  schemaVersion: "report-1",
  run: { durationMs: 1,
    results: [{ titlePath: [red === null ? "e2e/ok.spec.ts" : "e2e/" + red + ".spec.ts", "it works"], status: red === null ? "passed" : "failed",
      ...(red === null ? {} : { attempts: [{ error: { message: "Error: expected the badge to show" } }] }) }],
    summary: { selected: 1, passed: red === null ? 1 : 0, failed: red === null ? 0 : 1 } },
}));
process.exit(red === null ? 0 : 1);
`;

const DAY_MS = 86_400_000;

// How it could fail: the nightly opens an agent chat (a green night costs a turn); it runs in the
// owner's checkout or not at main's head; a red night opens no card, or a second one the next red
// night; the card is parked in Needs you (the dispatcher never pulls it); a green night is not recorded, so an unchanged main
// runs the whole suite again every night.
test("scheduled-nightly-e2e-on-main", async () => {
  test.setTimeout(180_000);
  const t = "scheduled-nightly-e2e-on-main";
  const { page, dataDir, repo, setClock } = await setup();
  const state = mkdtempSync(join(tmpdir(), "aftermath-nightly-"));
  dirs.push(state);
  const script = join(state, "suite.cjs");
  writeFileSync(script, NIGHTLY_SUITE);
  writeFileSync(join(state, "mode"), "red:badges");
  writeFileSync(join(state, "runs.jsonl"), "");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo }).toString().trim();
  const projectId = query<{ id: string }>(dataDir, "SELECT id FROM projects WHERE path = ?", repo)[0]?.id as string;
  expect(projectId).toBeTruthy();
  // The owner's Board → Tests settings: the E2E command, and the suite outside the sandbox.
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const setting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    setting.run(`board.e2eCommand.${projectId}`, `FAKE_STATE='${state}' '${process.execPath}' '${script}'`);
    setting.run(`board.suiteUnsandboxed.${projectId}`, "1");
  } finally {
    db.close();
  }

  // The Scheduled panel's "Nightly e2e": a prefilled form with no prompt, only what it does.
  await openScheduledPanel(page);
  await page.getByTestId("scheduled-new-nightly").first().click();
  const dialog = page.getByTestId("scheduled-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(dialog.getByTestId("scheduled-title")).toHaveValue("Nightly e2e on main");
  await expect(dialog.getByTestId("scheduled-action")).toContainText("Runs the whole e2e suite at main's head");
  await expect(dialog.getByTestId("scheduled-prompt")).toHaveCount(0);
  await expect(dialog.getByTestId("scheduled-target")).toHaveCount(0);
  await expect(dialog.getByTestId("scheduled-schedule")).toHaveValue("every day at 03:00");
  await expect(dialog.getByTestId("scheduled-preview-words")).toHaveText("Every day at 03:00");
  await screenshot(page, t, "form");
  const task = await saveTask(page, dataDir, "Nightly e2e on main");
  expect(query<{ action: string; target: string }>(dataDir, "SELECT action, target FROM scheduled_tasks WHERE id = ?", task.id)).toEqual([
    { action: "main-e2e", target: "card" },
  ]);
  // One per project.
  await page.getByTestId("scheduled-new-nightly").first().click();
  await dialog.getByTestId("scheduled-save").click();
  await expect(dialog.getByTestId("scheduled-title-error")).toHaveText("This project has a nightly e2e task already.", { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });

  const row = page.locator(`[data-testid="scheduled-row"][data-task-id="${task.id}"]`);
  // The nightly's tile is a test run's (flask).
  await expect(row.getByTestId("scheduled-row-kind")).toHaveAttribute("data-kind", "test");
  await expect(row.getByTestId("scheduled-row-kind").locator('[data-icon="test"]')).toHaveCount(1);
  const nights = () => runsOf(dataDir, task.id).filter((r) => r.status !== "missed");
  const suiteRuns = () =>
    readFileSync(join(state, "runs.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { cwd: string; head: string; nightly: string | null });
  type RedCard = { id: string; column_id: string; title: string; attention: string | null; description: string };
  const redCards = () =>
    query<RedCard>(dataDir, "SELECT id, column_id, title, attention, description FROM cards WHERE title LIKE 'main is red: %'");
  const slot = task.next_run_at as number;

  // Night 1: main is red. One Urgent To do card; auto-pull is off here, so nothing would start it
  // and it waits in Needs you (review 2026-12-21: with no attention it sat unseen while the merge
  // queue held every merge for it); no agent chat was opened.
  const shaA = git("rev-parse", "HEAD");
  setClock(slot + 1_000);
  await expect.poll(() => nights().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["failed"]);
  expect(suiteRuns()).toEqual([{ cwd: expect.stringContaining(".aftermath/nightly/"), head: shaA, nightly: "1" }]);
  // The clean worktree is gone after the run; the owner's checkout was never the suite's cwd.
  expect(existsSync(suiteRuns()[0]!.cwd)).toBe(false);
  // The Needs you hold lands right after the card's write: wait for it.
  await expect.poll(() => redCards()[0]?.attention, { timeout: UI_MS, ...POLL }).toBe("tests-failed");
  const [card] = redCards();
  expect(card).toMatchObject({ column_id: "todo", title: "main is red: e2e/badges.spec.ts", attention: "tests-failed" });
  expect(card!.description).toContain(shaA);
  expect(card!.description).toContain("e2e/badges.spec.ts › it works · Error: expected the badge to show");
  expect(card!.description).toContain("Report: file://");
  expect(nights()[0]?.card_id).toBe(card!.id);
  // Harness 2026-12-13: the night's results are main's baseline (a card's failure in that test is
  // then "red on main", not the card's).
  expect(
    query<{ name: string; failed: number; sha: string; source: string }>(
      dataDir,
      "SELECT name, failed, sha, source FROM main_test_results WHERE project_id = ?",
      projectId,
    ),
  ).toEqual([{ name: "e2e/badges.spec.ts › it works", failed: 1, sha: shaA, source: "nightly" }]);
  expect(query(dataDir, "SELECT id FROM threads WHERE scheduled_task_id = ?", task.id)).toEqual([]);
  await expect(row.getByTestId("scheduled-row-status")).toHaveText("Failed", { timeout: UI_MS });
  await screenshot(page, t, "red");

  // Night 2: main moved and is still red (another spec): the same card, updated.
  writeFileSync(join(repo, "src/app.ts"), "export const a = 2;\n");
  git("commit", "-q", "-am", "change on main");
  const shaB = git("rev-parse", "HEAD");
  writeFileSync(join(state, "mode"), "red:usage");
  setClock(slot + DAY_MS + 1_000);
  await expect.poll(() => nights().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["failed", "failed"]);
  expect(suiteRuns().at(-1)?.head).toBe(shaB);
  await expect.poll(() => redCards()[0]?.title, { timeout: UI_MS, ...POLL }).toBe("main is red: e2e/usage.spec.ts");
  await expect.poll(() => redCards()[0]?.attention, { timeout: UI_MS, ...POLL }).toBe("tests-failed");
  const after = redCards();
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ id: card!.id, title: "main is red: e2e/usage.spec.ts", attention: "tests-failed" });
  expect(after[0]!.description).toContain(shaB);
  // 2026-12-13: the main batch's tick runs beside the nightly. Main moved by a plain commit (no
  // merge), so it started no batch run (the nights above are the only runs), and each night's
  // whole-suite run closed the batch at its sha. No green yet: no merge is blamed.
  expect(runsOf(dataDir, task.id).filter((r) => r.status !== "missed")).toHaveLength(2);
  expect(
    query<{ value: string }>(dataDir, "SELECT value FROM settings WHERE key = ?", `scheduled.mainBatch.${projectId}`)[0]?.value.split(" ")[0],
  ).toBe(shaB);
  expect(after[0]!.description).not.toContain("Bisected:");

  // Night 3: green. Main's sha is recorded; no new card.
  writeFileSync(join(state, "mode"), "green");
  setClock(slot + 2 * DAY_MS + 1_000);
  await expect.poll(() => nights().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["done", "failed", "failed"]);
  expect(query<{ value: string }>(dataDir, "SELECT value FROM settings WHERE key = ?", `scheduled.mainE2eGreen.${projectId}`)).toEqual([
    { value: shaB },
  ]);
  expect(redCards()).toHaveLength(1);

  // Night 4: main has not moved since its green run: skipped, no suite.
  setClock(slot + 3 * DAY_MS + 1_000);
  await expect
    .poll(() => nights().map((r) => r.status), { timeout: RUN_MS, ...POLL })
    .toEqual(["skipped-unchanged", "done", "failed", "failed"]);
  expect(suiteRuns()).toHaveLength(3);
  await expect(row.getByTestId("scheduled-row-status")).toHaveText("Skipped", { timeout: UI_MS });
  await expect(row.getByTestId("scheduled-row-status")).toHaveAttribute("title", "Skipped: main has not changed since its last green run");
  await screenshot(page, t, "skipped");

  // Review 2026-12-21: the card still waits in Needs you (auto-pull is still off). Turning the
  // board's auto-pull on releases that hold, so the dispatcher can pull the card; before, it stayed
  // parked until the owner started it by hand or another red night came.
  type Held = { attention: string | null; last_error: string | null };
  const held = () => query<Held>(dataDir, "SELECT attention, last_error FROM cards WHERE id = ?", card!.id)[0];
  expect(held()).toMatchObject({ attention: "tests-failed", last_error: expect.stringContaining("auto-pull is off") });
  const on = await rawRpc(page, "SetBoardAutoPull", { projectId, autoPull: true });
  expect(on.ok).toBe(true);
  await expect.poll(() => held()?.attention, { timeout: UI_MS, ...POLL }).not.toBe("tests-failed");
  expect(held()?.last_error ?? "").not.toContain("auto-pull is off");
});

// Harness 2026-12-14: three "main is red" cards in one day were opened in To do with `tests-failed`
// and sat there unrun (the dispatcher never pulls a card with an attention) until the owner moved
// each by hand, while the merge queue held every merge for them.
//
// How it could fail: the red card is opened with an attention (Needs you) and never starts; it
// starts only after the owner moves it; a queued merge is not held while it is open, or stays held
// once main is green again.
test("main-red-card-starts-at-once-and-the-held-merge-goes-once-main-is-green", async () => {
  test.setTimeout(240_000);
  const t = "main-red-card-starts-at-once-and-the-held-merge-goes-once-main-is-green";
  const { page, dataDir, repo, setClock } = await setup({ AFTERMATH_TEST_MERGE_QUEUE: "on" });
  const state = mkdtempSync(join(tmpdir(), "aftermath-nightly-"));
  dirs.push(state);
  const script = join(state, "suite.cjs");
  writeFileSync(script, NIGHTLY_SUITE);
  writeFileSync(join(state, "mode"), "red:badges");
  writeFileSync(join(state, "runs.jsonl"), "");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd }).toString().trim();
  const projectId = query<{ id: string }>(dataDir, "SELECT id FROM projects WHERE path = ?", repo)[0]?.id as string;
  expect(projectId).toBeTruthy();
  // A merge check that passes only once main has the fix (`src/green.ts`).
  const check = "test -f src/green.ts";
  const setting = (key: string, value: string) => {
    const db = new DatabaseSync(join(dataDir, "aftermath.db"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    } finally {
      db.close();
    }
  };
  setting(`board.e2eCommand.${projectId}`, `FAKE_STATE='${state}' '${process.execPath}' '${script}'`);
  setting(`board.suiteUnsandboxed.${projectId}`, "1");
  setting(`merge.checks.${projectId}`, JSON.stringify([check]));
  // The owner's "Auto-pull from Todo" is on (as on the boards where the red cards sat unrun).
  const on = await rawRpc(page, "SetBoardAutoPull", { projectId, autoPull: true });
  expect(on.ok).toBe(true);

  await openScheduledPanel(page);
  await page.getByTestId("scheduled-new-nightly").first().click();
  await expect(page.getByTestId("scheduled-dialog")).toBeVisible({ timeout: UI_MS });
  const task = await saveTask(page, dataDir, "Nightly e2e on main");
  const nights = () => runsOf(dataDir, task.id).filter((r) => r.status !== "missed");
  type Row = { id: string; column_id: string; attention: string | null; priority: string };
  const redCard = () =>
    query<Row>(dataDir, "SELECT id, column_id, attention, priority FROM cards WHERE title LIKE 'main is red: %'")[0];
  const activity = (cardId: string) =>
    query<{ text: string }>(dataDir, "SELECT text FROM card_activity WHERE card_id = ? ORDER BY rowid", cardId).map((r) => r.text);

  // Night 1: main is red. The card opens Urgent with no attention, and the dispatcher starts it
  // at once: no owner action (no move, no chat), never in Needs you.
  setClock((task.next_run_at as number) + 1_000);
  await expect.poll(() => nights().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["failed"]);
  const opened = redCard();
  expect(opened).toMatchObject({ priority: "urgent", attention: null });
  await expect.poll(() => activity(opened!.id).includes("Started by the dispatcher"), { timeout: RUN_MS, ...POLL }).toBe(true);
  expect(redCard()!.column_id).not.toBe("todo");
  expect(query(dataDir, "SELECT id FROM card_runs WHERE card_id = ?", opened!.id).length).toBeGreaterThan(0);
  await screenshot(page, t, "started");

  // A card queued to merge while the red card is open: its check fails, and it holds on the
  // nightly's card (no round spent, never sent back).
  const merging = await rawRpc(page, "CreateCard", { projectId, column: "backlog", title: "held merge card" });
  expect(merging.ok).toBe(true);
  const mergeId = (merging.ok ? (merging.value as { id: string }) : { id: "" }).id;
  const base = git(repo, "rev-parse", "HEAD");
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const worktree = join(repo, ".aftermath", "worktrees", "held-merge");
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  git(repo, "worktree", "add", "-q", "-b", "aftermath/held-merge", worktree, base);
  writeFileSync(join(worktree, "src", "feature.ts"), "export const feature = 1;\n");
  git(worktree, "add", "src/feature.ts");
  git(worktree, "commit", "-q", "-m", "card held-merge");
  {
    const db = new DatabaseSync(join(dataDir, "aftermath.db"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare(
        `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, removed_at, origin)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 'active', ?, NULL, 'card')`,
      ).run("wt-held-merge", projectId, mergeId, worktree, "aftermath/held-merge", `refs/heads/${target}`, base, new Date().toISOString());
      db.prepare(
        `UPDATE cards SET column_id = 'merge', merge_state = 'queued', merge_reason = NULL, merge_queued_at = ?, merge_queued_by = 'owner' WHERE id = ?`,
      ).run(Date.now(), mergeId);
    } finally {
      db.close();
    }
  }
  const mergeOf = () => query<{ merge_state: string | null; merge_reason: string | null }>(dataDir, "SELECT merge_state, merge_reason FROM cards WHERE id = ?", mergeId)[0];
  const pass = async () => expect((await rawRpc(page, "SetMergeQueuePaused", { projectId, paused: false })).ok).toBe(true);
  await pass();
  await expect.poll(() => mergeOf()?.merge_state ?? null, { timeout: 60_000, ...POLL }).toBe("waiting");
  expect(mergeOf()!.merge_reason).toContain("(the nightly: main is red: e2e/badges.spec.ts): waiting for main to go green");

  // Main goes green: the fix lands on main, and the next night's whole suite passes.
  writeFileSync(join(repo, "src", "green.ts"), "export const green = true;\n");
  git(repo, "add", "src/green.ts");
  git(repo, "commit", "-q", "-m", "main is green again");
  const green = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(state, "mode"), "green");
  setClock((task.next_run_at as number) + DAY_MS + 1_000);
  await expect.poll(() => nights().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["done", "failed"]);

  // The held card merges on top of the green main, with no owner action.
  await pass();
  await expect.poll(() => mergeOf()?.merge_state ?? null, { timeout: 60_000, ...POLL }).toBe("merged");
  const head = git(repo, "rev-parse", "HEAD");
  expect(git(repo, "rev-list", "--parents", "-n", "1", head).split(" ")[1]).toBe(green);
  await screenshot(page, t, "merged");
});

/**
 * 2026-12-13 (main batch): a fake e2e CLI whose result is a property of the commit it runs at:
 * red when `src/badge.ts` there says "broken". It notes each run: HEAD, E2E_NIGHTLY (the whole
 * suite), E2E_BASE and E2E_TEST_INSTRUCTIONS (a bisection probe at a merge commit).
 */
/** Board › Tests, the main batch's line (exact copy of MAIN_BATCH_COPY / MAIN_BATCH_OFF_COPY). */
const MAIN_BATCH_ON_TEXT =
  "The whole suite runs on main once per batch of merges: as soon as no test run is queued, and at least every set number of hours while the queue is busy. Cards run only their affected tests.";
const MAIN_BATCH_OFF_TEXT =
  "The whole suite does not run on main: that needs the “Nightly e2e on main” scheduled task turned on and the suite allowed outside the sandbox. Cards run only their affected tests.";

const BATCH_SUITE = `
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const state = process.env.FAKE_STATE;
const out = process.argv[process.argv.indexOf("--output") + 1];
const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
const broken = (file) => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("broken");
// Review 2026-12-14: three specs, each red when its file says "broken".
const specs = [["e2e/badges.spec.ts", "src/badge.ts"], ["e2e/usage.spec.ts", "src/usage.ts"], ["e2e/cli.spec.ts", "src/cli.ts"]];
const results = specs.map(([spec, file]) => ({ spec, red: broken(file) }));
const red = results.some((r) => r.red);
fs.appendFileSync(path.join(state, "runs.jsonl"), JSON.stringify({
  head, nightly: process.env.E2E_NIGHTLY ?? null, base: process.env.E2E_BASE ?? null,
  instructions: process.env.E2E_TEST_INSTRUCTIONS ?? null, red,
}) + "\\n");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
  schemaVersion: "report-1",
  run: { durationMs: 1,
    results: results.map((r) => ({ titlePath: [r.spec, "it shows"], status: r.red ? "failed" : "passed",
      ...(r.red ? { attempts: [{ error: { message: "Error: expected it to show" } }] } : {}) })),
    summary: { selected: results.length, passed: results.filter((r) => !r.red).length, failed: results.filter((r) => r.red).length } },
}));
process.exit(red ? 1 : 0);
`;

// How it could fail: merges never start a whole-suite run on main (or start one per merge); a red
// batch is not bisected, or bisected without the failing spec, or names the wrong merge (the head,
// or the first of the batch); a probe runs the whole suite or at main's head instead of the merge
// commit; anything is reverted on main.
test("main-batch-bisects-to-the-merge", async () => {
  test.setTimeout(180_000);
  const t = "main-batch-bisects-to-the-merge";
  const { page, dataDir, repo } = await setup();
  const state = mkdtempSync(join(tmpdir(), "aftermath-batch-"));
  dirs.push(state);
  const script = join(state, "suite.cjs");
  writeFileSync(script, BATCH_SUITE);
  writeFileSync(join(state, "runs.jsonl"), "");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo }).toString().trim();
  const projectId = query<{ id: string }>(dataDir, "SELECT id FROM projects WHERE path = ?", repo)[0]?.id as string;
  expect(projectId).toBeTruthy();
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const setting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    setting.run(`board.e2eCommand.${projectId}`, `FAKE_STATE='${state}' '${process.execPath}' '${script}'`);
    setting.run(`board.suiteUnsandboxed.${projectId}`, "1");
  } finally {
    db.close();
  }
  // Review 2026-12-14: without the nightly task the whole suite runs nowhere, and Board › Tests says
  // so (not that it runs on main per batch).
  const testSettingsLine = async () => {
    if (!(await readyBoard(page).isVisible().catch(() => false))) await openBoardViaKey(page);
    // Board settings › Advanced › Tests › More (the board's `…` menu is gone, 2026-12-19).
    await openBoardSettings(page, "advanced", { more: "test-settings-more" });
    const settings = page.getByTestId("board-test-settings");
    await expect(settings).toBeVisible({ timeout: UI_MS });
    return settings.getByTestId("test-settings-main-batch");
  };
  const closeTestSettings = async () => {
    await closeBoardSettings(page);
    await expect(page.getByTestId("board-test-settings")).toBeHidden({ timeout: UI_MS });
  };
  await expect(await testSettingsLine()).toHaveText(MAIN_BATCH_OFF_TEXT, { timeout: UI_MS });
  await screenshot(page, t, "settings-no-nightly");
  await closeTestSettings();

  // The project's nightly task: the vehicle of main's batches.
  await openScheduledPanel(page);
  await page.getByTestId("scheduled-new-nightly").first().click();
  const task = await saveTask(page, dataDir, "Nightly e2e on main");
  const runs = () => runsOf(dataDir, task.id);
  type SuiteRun = { head: string; nightly: string | null; base: string | null; instructions: string | null; red: boolean };
  const suiteRuns = () =>
    readFileSync(join(state, "runs.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as SuiteRun);

  // Main is green at A (Run now): the batch starts there.
  const shaA = git("rev-parse", "HEAD");
  const row = page.locator(`[data-testid="scheduled-row"][data-task-id="${task.id}"]`);
  await row.getByTestId("scheduled-run-now").click();
  await expect.poll(() => runs().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["done"]);
  expect(suiteRuns()).toEqual([expect.objectContaining({ head: shaA, nightly: "1", red: false })]);

  // Three cards merge; the second one breaks the badge. Made on a side branch and moved onto main
  // in one step, so the idle board sees the whole batch at once (not a batch per merge).
  const main = git("rev-parse", "--abbrev-ref", "HEAD");
  git("checkout", "-q", "-b", "integration");
  const merges: string[] = [];
  for (const [i, body] of [
    [1, "export const one = 1;\n"],
    [2, "export const badge = 'broken';\n"],
    [3, "export const three = 3;\n"],
  ] as const) {
    git("checkout", "-q", "-b", `card-${i}`);
    writeFileSync(join(repo, i === 2 ? "src/badge.ts" : `src/c${i}.ts`), body);
    git("add", ".");
    git("commit", "-q", "-m", `card ${i}`);
    git("checkout", "-q", "integration");
    git("merge", "-q", "--no-ff", `card-${i}`, "-m", `Merge aftermath/card-${i}: Card ${i}`);
    merges.push(git("rev-parse", "HEAD"));
  }
  const [m1, m2, m3] = merges as [string, string, string];
  git("checkout", "-q", main);
  git("merge", "-q", "--ff-only", "integration");
  /** Merges `card-<i>` (one file) on `integration`, then moves main onto it in one step. */
  const mergeCards = (cards: ReadonlyArray<readonly [number, string, string]>): string[] => {
    const made: string[] = [];
    git("checkout", "-q", "integration");
    git("merge", "-q", "--ff-only", main);
    for (const [i, file, body] of cards) {
      git("checkout", "-q", "-b", `card-${i}`);
      writeFileSync(join(repo, file), body);
      git("add", ".");
      git("commit", "-q", "-m", `card ${i}`);
      git("checkout", "-q", "integration");
      git("merge", "-q", "--no-ff", `card-${i}`, "-m", `Merge aftermath/card-${i}: Card ${i}`);
      made.push(git("rev-parse", "HEAD"));
    }
    git("checkout", "-q", main);
    git("merge", "-q", "--ff-only", "integration");
    return made;
  };

  // No test run is queued: the batch runs at once, once, at main's head; it is red and bisected.
  await expect.poll(() => runs().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["failed", "done"]);
  const [batch] = runs();
  expect(batch!.trigger).toBe("schedule");
  const after = suiteRuns().slice(1);
  expect(after[0]).toMatchObject({ head: m3, nightly: "1", red: true });
  // Probes at merge commits, never the whole suite: the newest merge first (the failure must show
  // up in a probe there, else no merge is blamed), then oldest first: M1 green, M2 red.
  const instructions = JSON.stringify({ specs: ["e2e/badges.spec.ts"], repeatEach: 1 });
  expect(after.slice(1)).toEqual([
    { head: m3, nightly: null, base: m2, instructions, red: true },
    { head: m1, nightly: null, base: shaA, instructions, red: false },
    { head: m2, nightly: null, base: m1, instructions, red: true },
  ]);
  const card = query<{ id: string; title: string; description: string }>(
    dataDir,
    "SELECT id, title, description FROM cards WHERE id = ?",
    batch!.card_id as string,
  )[0];
  expect(card?.title).toBe("main is red: e2e/badges.spec.ts");
  expect(card?.description).toContain(`Bisected: the merge that broke main is ${m2.slice(0, 10)} Merge aftermath/card-2: Card 2. Nothing was reverted.`);
  // Nothing reverted: main is still at M3.
  expect(git("rev-parse", "HEAD")).toBe(m3);
  // The owner sees the red batch on the task's row.
  await expect(row.getByTestId("scheduled-row-status")).toHaveText("Failed", { timeout: UI_MS });
  await screenshot(page, t, "bisected");

  // Review 2026-12-14: main stays red (badges) and card 5 breaks usage. The second batch bisects
  // only the new failing spec, over the merges after the first red batch: card 5 is named, not
  // card 2 again.
  const [m4, m5] = mergeCards([
    [4, "src/c4.ts", "export const four = 4;\n"],
    [5, "src/usage.ts", "export const usage = 'broken';\n"],
  ]) as [string, string];
  await expect.poll(() => runs().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["failed", "failed", "done"]);
  const second = suiteRuns().slice(after.length + 1);
  expect(second[0]).toMatchObject({ head: m5, nightly: "1", red: true });
  const usageOnly = JSON.stringify({ specs: ["e2e/usage.spec.ts"], repeatEach: 1 });
  expect(second.slice(1)).toEqual([
    { head: m5, nightly: null, base: m4, instructions: usageOnly, red: true },
    { head: m4, nightly: null, base: m3, instructions: usageOnly, red: true },
  ]);
  const redCard = () =>
    query<{ id: string; description: string }>(dataDir, "SELECT id, description FROM cards WHERE id = ?", runs()[0]!.card_id as string)[0];
  expect(redCard()?.description).toContain(`Bisected: the merge that broke main is ${m5.slice(0, 10)} Merge aftermath/card-5: Card 5. Nothing was reverted.`);
  expect(redCard()?.description).not.toContain(`Bisected: the merge that broke main is ${m2.slice(0, 10)}`);

  // Review 2026-12-14: a commit pushed straight to main (no merge) breaks the CLI, then card 6
  // merges. Only merges are listed, but before card 6 is named its first parent (that commit) is
  // probed: red there, so no merge is blamed.
  writeFileSync(join(repo, "src/cli.ts"), "export const cli = 'broken';\n");
  git("add", ".");
  git("commit", "-q", "-m", "harness fix straight on main");
  const direct = git("rev-parse", "HEAD");
  const [m6] = mergeCards([[6, "src/c6.ts", "export const six = 6;\n"]]) as [string];
  await expect.poll(() => runs().map((r) => r.status), { timeout: RUN_MS, ...POLL }).toEqual(["failed", "failed", "failed", "done"]);
  const third = suiteRuns().slice(after.length + second.length + 1);
  const cliOnly = JSON.stringify({ specs: ["e2e/cli.spec.ts"], repeatEach: 1 });
  expect(third.slice(1)).toEqual([
    { head: m6, nightly: null, base: direct, instructions: cliOnly, red: true },
    { head: direct, nightly: null, base: m5, instructions: cliOnly, red: true },
  ]);
  expect(redCard()?.description).toContain(
    `Bisection: the merge that broke main is not known (main was already red at ${direct.slice(0, 10)}, before the merge ${m6.slice(0, 10)}: a commit that is not a merge broke it).`,
  );
  // Card 6's branch merged, but no "bisected to this card" line was added anywhere for it.
  expect(redCard()?.description).not.toContain(`Bisected: the merge that broke main is ${m6.slice(0, 10)}`);
  await screenshot(page, t, "direct-commit");

  // With the nightly task (and the suite outside the sandbox), Board › Tests says the whole suite
  // runs per batch. Checked last: the board takes the dock the Scheduled panel's rows were in.
  await expect(await testSettingsLine()).toHaveText(MAIN_BATCH_ON_TEXT, { timeout: UI_MS });
  await closeTestSettings();
});
