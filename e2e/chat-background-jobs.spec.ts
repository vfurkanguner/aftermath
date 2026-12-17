// AFT-571: a background job an agent started (a background Bash command) is shown in the chat
// while it runs, and when the session that owns it ends (here: the owner stops the turn) the chat
// says plainly that it was cut, and why. On the real built app, the scripted agent standing in for
// Claude (its `backgroundBash` step: the call, its launch result and the adapter's job signal; a
// stopped turn ends its session, as the Claude adapter's does).
//
// How this can fail (written before the code):
// - the job is not recorded, so no "running in background" row shows above the composer;
// - the session ends and nothing is said: no notice in the chat, the job still shown as running;
// - the line names no command or no reason, or the job is stored as failed instead of cut;
// - a board_run_job job dies with its turn, is not listed, or Stop leaves its process running.
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("chat-background-jobs");
const tr = newP13Tracker();
const TURN_MS = 30_000;
const AGENT_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");
const launchEnv = () => e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: AGENT_FIXTURES_DIR });
/** e2e/fixtures/agent/background-build.json: a background `pnpm run build:all`, then the turn hangs. */
const PROMPT = "background-build please";
const COMMAND = "pnpm run build:all";
const CUT_LINE = `Background job '${COMMAND}' was cut when the turn was stopped.`;

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const notices = (e: P13Env, threadId: string): string[] =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "notice")
    .map((ev) => (ev.body as { text: string }).text);

test("chat-background-job-cut-notice", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const thread = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "background build",
  });
  const panel = await openThreadById(e.page, thread.id);
  await sendRpc(e.page, thread.id, PROMPT);

  // While it runs, the chat shows it above the composer.
  const row = panel.getByTestId("background-job");
  await expect(row).toHaveCount(1, { timeout: TURN_MS });
  await expect(row).toContainText("Running in background");
  await expect(row).toContainText(COMMAND);
  await screenshot(e.page, "chat-background-job-cut-notice", "running");

  // The owner stops the turn: its session ends, and the build with it.
  await panel.getByTestId("composer-stop").click();
  await expect.poll(() => notices(e, thread.id), { timeout: TURN_MS }).toContain(CUT_LINE);
  await expect(panel.locator('[role="log"]').getByText(CUT_LINE)).toBeVisible({ timeout: UI_MS });
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "chat-background-job-cut-notice", "cut");
});

/** The stored board job of the thread (`background_jobs`, 0083). */
const boardJobOf = (e: P13Env, threadId: string): { state: string; pid: number | null } | undefined => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db
      .prepare("SELECT state, pid FROM background_jobs WHERE thread_id = ? AND kind = 'board' ORDER BY started_at DESC LIMIT 1")
      .get(threadId) as { state: string; pid: number | null } | undefined;
  } finally {
    db.close();
  }
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// board_run_job (e2e/fixtures/agent/board-job.json): the server runs `sleep 120` as its own job. It
// outlives the turn that started it, the chat lists it with a Stop, and Stop ends its process group
// and says so in the chat (no report turn for a stop).
test("chat-board-job-outlives-turn-and-stops", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const thread = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "board job",
  });
  const panel = await openThreadById(e.page, thread.id);
  const turn = await sendRpc(e.page, thread.id, "board-job please");
  // The turn ends; the job does not.
  expect((await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS)).type).toBe("turn-completed");
  const result = storedEvents(e.dataDir, thread.id).find((ev) => ev.type === "tool-result");
  expect((result?.body as { output: string; isError: boolean }).isError).toBe(false);
  expect((result?.body as { output: string }).output).toMatch(/^Started job /);

  const row = panel.getByTestId("background-job");
  await expect(row).toHaveCount(1, { timeout: UI_MS });
  await expect(row).toHaveAttribute("data-kind", "board");
  await expect(row).toContainText("Job running");
  await expect(row).toContainText("sleep 120");
  const stored = boardJobOf(e, thread.id);
  expect(stored?.state).toBe("running");
  expect(stored?.pid).not.toBeNull();
  expect(alive(stored!.pid!)).toBe(true);
  await screenshot(e.page, "chat-board-job-outlives-turn-and-stops", "running");

  // Stop from the chat: its process group ends, and the chat says it was stopped.
  await row.getByTestId("background-job-stop").click();
  await expect(row).toHaveCount(0, { timeout: TURN_MS });
  await expect(panel.locator('[role="log"]').getByText(/Background job 'sleep 120' was stopped after \d+s\./)).toBeVisible({
    timeout: UI_MS,
  });
  await expect.poll(() => boardJobOf(e, thread.id)?.state, { timeout: UI_MS }).toBe("stopped");
  await expect.poll(() => alive(stored!.pid!), { timeout: UI_MS }).toBe(false);
  // A stop is the owner's own: no report turn starts for it.
  await e.page.waitForTimeout(1_000);
  expect(storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "user-message")).toHaveLength(1);
  await screenshot(e.page, "chat-board-job-outlives-turn-and-stops", "stopped");
});
