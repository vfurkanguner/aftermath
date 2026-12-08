import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { p14 } from "./helpers/phase14";
import { storedEvents } from "./helpers/phase9";
import { addProject, FIXTURES_DIR, makeGitRepo, realPath } from "./helpers/project";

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

const setup = async () => {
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

/** UI 1: the sidebar's one Scheduled entry (under Usage) opens the dock panel of every project's tasks. */
const openScheduledPanel = async (page: Page) => {
  await page.getByTestId("open-scheduled").click();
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
