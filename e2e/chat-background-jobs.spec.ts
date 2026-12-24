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
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { echoOf } from "./helpers/pipeline";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("chat-background-jobs");
const tr = newP13Tracker();
const TURN_MS = 30_000;
const AGENT_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");
const launchEnv = () => e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: AGENT_FIXTURES_DIR });
/** e2e/fixtures/agent/background-build.json: a background `pnpm run build:all`, then the turn hangs. */
const PROMPT = "background-build please";
const COMMAND = "pnpm run build:all";
/** The same, as the chat draws it. */
const CUT_SHOWN = `${COMMAND} was cut off when the turn was stopped`;
/** Opens the list of running jobs in the composer's tray. */
const openJobs = (panel: Locator): Promise<void> => panel.getByTestId("background-jobs-toggle").click({ timeout: TURN_MS });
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
  const tray = panel.getByTestId("background-jobs");
  await expect(tray).toContainText("1 running in the background", { timeout: TURN_MS });
  await openJobs(panel);
  const row = panel.getByTestId("background-job");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(COMMAND);
  await screenshot(e.page, "chat-background-job-cut-notice", "running");

  // The owner stops the turn: its session ends, and the build with it.
  await panel.getByTestId("composer-stop").click();
  await expect.poll(() => notices(e, thread.id), { timeout: TURN_MS }).toContain(CUT_LINE);
  await expect(panel.getByTestId("job-ended")).toHaveText(CUT_SHOWN, { timeout: UI_MS });
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "chat-background-job-cut-notice", "cut");
});

/** The agent's reply text of one turn (its stored text deltas, joined). */
const replyOf = (e: P13Env, threadId: string, turnId: string): string =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.turnId === turnId && ev.type === "text-delta")
    .map((ev) => String(ev.body.text ?? ""))
    .join("");

// AFT-603: the note about cut background jobs reaches the agent on the owner's next message, never
// in its system prompt. The prompt is part of the Claude adapter's session key: a note there made
// the turn after a cut (and the one after that) replace the session, cutting whatever background
// work it ran, so one cut bred the next. `echo-options` (replayed through the real Claude adapter)
// echoes the system prompt the adapter got; the fallback `echo` fixture echoes the message it got.
//
// How this can fail:
// - the note is back in the system prompt (the echoed `systemAppend` changes after the cut);
// - the note is lost (the next message's echo does not start with it) or told twice;
// - the note shows in the owner's own message (the stored `user-message` text is not theirs).
test("chat-cut-note-rides-on-the-next-message-not-the-system-prompt", async () => {
  test.setTimeout(TURN_MS * 6);
  const e = await setupP13(tr, launchEnv());
  const thread = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "cut note",
  });
  const panel = await openThreadById(e.page, thread.id);
  const log = panel.locator('[role="log"]');

  // The system prompt before any cut.
  const first = await sendRpc(e.page, thread.id, "echo-options please");
  expect((await waitTurnEnd(e.dataDir, thread.id, first, TURN_MS)).type).toBe("turn-completed");
  const before = echoOf(e, thread.id).systemAppend;
  expect(before ?? "").not.toContain("Aftermath note");

  // A background build is cut when the owner stops its turn.
  await sendRpc(e.page, thread.id, PROMPT);
  await expect(panel.getByTestId("background-jobs")).toBeVisible({ timeout: TURN_MS });
  await panel.getByTestId("composer-stop").click();
  await expect.poll(() => notices(e, thread.id), { timeout: TURN_MS }).toContain(CUT_LINE);
  await expect(log.getByTestId("job-ended")).toHaveText(CUT_SHOWN, { timeout: UI_MS });

  // The next message carries the note to the agent; the owner's own message stays theirs.
  const noted = await sendRpc(e.page, thread.id, "after the cut");
  expect((await waitTurnEnd(e.dataDir, thread.id, noted, TURN_MS)).type).toBe("turn-completed");
  const reply = replyOf(e, thread.id, noted);
  expect(reply.startsWith("You said: Aftermath note: background jobs from an earlier session of this chat were cut")).toBe(true);
  expect(reply).toContain(`\`${COMMAND}\``);
  expect(reply.endsWith("\n\nafter the cut")).toBe(true);
  const own = storedEvents(e.dataDir, thread.id).find((ev) => ev.turnId === noted && ev.type === "user-message");
  expect(own?.body.text).toBe("after the cut");
  await expect(log.getByText(/You said: Aftermath note: background jobs from an earlier session/)).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "chat-cut-note-rides-on-the-next-message-not-the-system-prompt", "note-on-message");

  // The system prompt (the session key) is the same as before the cut.
  const again = await sendRpc(e.page, thread.id, "echo-options please");
  expect((await waitTurnEnd(e.dataDir, thread.id, again, TURN_MS)).type).toBe("turn-completed");
  expect(echoOf(e, thread.id).systemAppend).toBe(before);

  // Told once: the message after carries no note.
  const later = await sendRpc(e.page, thread.id, "told once");
  expect((await waitTurnEnd(e.dataDir, thread.id, later, TURN_MS)).type).toBe("turn-completed");
  expect(replyOf(e, thread.id, later)).toBe("You said: told once");
  await expect(log.getByText("You said: told once")).toBeVisible({ timeout: UI_MS });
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

  await openJobs(panel);
  const row = panel.getByTestId("background-job");
  await expect(row).toHaveCount(1, { timeout: UI_MS });
  await expect(row).toHaveAttribute("data-kind", "board");
  await expect(row).toContainText("sleep 120");
  const stored = boardJobOf(e, thread.id);
  expect(stored?.state).toBe("running");
  expect(stored?.pid).not.toBeNull();
  expect(alive(stored!.pid!)).toBe(true);
  await screenshot(e.page, "chat-board-job-outlives-turn-and-stops", "running");

  // Stop from the chat: its process group ends, and the chat says it was stopped.
  await row.getByTestId("background-job-stop").click();
  await expect(row).toHaveCount(0, { timeout: TURN_MS });
  await expect(panel.getByTestId("job-ended")).toHaveText(/^sleep 120 was stopped after \d+s$/, { timeout: UI_MS });
  // The owner's own stop: nothing to find out, nothing to run again.
  await expect(panel.getByTestId("job-follow-up")).toHaveCount(0);
  await expect.poll(() => boardJobOf(e, thread.id)?.state, { timeout: UI_MS }).toBe("stopped");
  await expect.poll(() => alive(stored!.pid!), { timeout: UI_MS }).toBe(false);
  // A stop is the owner's own: no report turn starts for it.
  await e.page.waitForTimeout(1_000);
  expect(storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "user-message")).toHaveLength(1);
  await screenshot(e.page, "chat-board-job-outlives-turn-and-stops", "stopped");
});

// Background-*.dc.html: two jobs the agent named (e2e/fixtures/agent/checkout-check.json). The tray
// counts them; opened, it says what each is and how far; the one that fails leaves a line that opens
// to what it printed, and under the agent's report the ways on, which ask the agent in words.
test("chat-background-work-as-drawn", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setupP13(tr, launchEnv());
  const thread = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "Checkout",
  });
  const panel = await openThreadById(e.page, thread.id);
  const turn = await sendRpc(e.page, thread.id, "checkout-check please");
  expect((await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS)).type).toBe("turn-completed");
  const tray = panel.getByTestId("background-jobs");
  await expect(tray).toContainText("2 running in the background", { timeout: UI_MS });
  await expect(panel.getByTestId("background-job")).toHaveCount(0);
  await screenshot(e.page, "chat-background-work-as-drawn", "running");
  await openJobs(panel);
  const check = panel.getByTestId("background-job").filter({ hasText: "Checkout test" });
  await expect(check).toContainText("6 of 13", { timeout: UI_MS });
  await expect(panel.getByTestId("background-job").filter({ hasText: "Web app" })).toContainText("Kept open for the test");
  await screenshot(e.page, "chat-background-work-as-drawn", "list");

  // The check fails.
  writeFileSync(join(e.repo, ".finish-check"), "");
  const ended = panel.getByTestId("job-ended");
  await expect(ended).toHaveText(/^Checkout test finished in \d+s$/, { timeout: TURN_MS });
  await expect(tray).toContainText("1 running in the background", { timeout: UI_MS });
  await expect(panel.getByTestId("job-follow-up")).toBeVisible({ timeout: TURN_MS });
  await screenshot(e.page, "chat-background-work-as-drawn", "finished");
  await ended.getByTestId("job-ended-toggle").click();
  await expect(ended.getByTestId("job-output")).toContainText("13 checks, 8 failed");
  await expect(ended).not.toContainText("for i in 1 2 3");
  await ended.getByTestId("job-command-toggle").click();
  await expect(ended).toContainText("for i in 1 2 3");
  await screenshot(e.page, "chat-background-work-as-drawn", "details");
  await ended.getByTestId("job-open-log").click();
  await expect(e.page.getByTestId("side-panel").getByText("waiting for the payment input to be visible").first()).toBeVisible({ timeout: UI_MS });

  // Find out why asks the agent, as the owner; then there is nothing left to offer.
  await panel.getByTestId("job-find-out-why").click();
  await expect(panel.getByTestId("message-user-text").last()).toHaveText("Find out why this failed: Checkout test", { timeout: UI_MS });
  await expect(panel.getByTestId("job-follow-up")).toHaveCount(0, { timeout: UI_MS });
});
