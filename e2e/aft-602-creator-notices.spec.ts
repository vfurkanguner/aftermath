// AFT-602: the chat that created a card hears what becomes of it, and a board_run_job job that ends
// with no exit is reported as died. Seen on other projects: none of the ways to "look when done"
// reported back by itself, so the owner polled with /loop; and a typecheck job started at night died
// with an empty log and no notice.
//
// How this can fail (written before the test):
// - the card comes to need the owner and its creating chat says nothing (no notice, no turn);
// - the notice repeats on every board tick instead of once;
// - a job killed from outside is stored as `failed`, or the chat says nothing / does not wake;
// - a job the app's quit ended stays `running` (a silent empty log) after the app comes back.
//
// The chat's notice is asserted on its own element (`turn-notice`): the woken turn's message quotes
// the same line.
//
// Each test runs the built app on a fresh data dir; no paid model: the scripted agent's fixtures
// (e2e/fixtures/agent/aft-602) are picked by the prompt's first word.
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { alive, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, sleep, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;
const RUN_MS = 90_000;
const here = dirname(fileURLToPath(import.meta.url));
const ENV = { AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/aft-602") };
const QUESTION = "ASK-602: keep the old CSV columns, or switch to the new schema?";
const CARD_TITLE = "askowner export format";
/** `CREATOR_REPORT_PREFIX`'s start (packages/server/src/chat/creator-notice.ts). */
const CREATOR_WAKE = "[Aftermath] A card this chat created changed while no turn was running.";
/** `JOB_REPORT_PREFIX`'s start (packages/server/src/chat/board-jobs.ts). */
const JOB_WAKE = "[Aftermath] A board_run_job job of this chat ended while no turn was running.";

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
    .map((ev) => String((ev.body as { text?: unknown }).text ?? ""));
const sent = (e: P13Env, threadId: string): string[] =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "user-message")
    .map((ev) => String((ev.body as { text?: unknown }).text ?? ""));

const newChat = (e: P13Env, title: string) =>
  rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title,
  });

/** The thread's newest board job as stored (`background_jobs`). */
const boardJobOf = (e: P13Env, threadId: string): { state: string; pid: number | null; reason: string | null } | undefined => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db
      .prepare("SELECT state, pid, reason FROM background_jobs WHERE thread_id = ? AND kind = 'board' ORDER BY started_at DESC LIMIT 1")
      .get(threadId) as { state: string; pid: number | null; reason: string | null } | undefined;
  } finally {
    db.close();
  }
};

/** Starts `sleep 120` as a board job of a new chat; returns the chat and the job's pid. */
const startBoardJob = async (e: P13Env): Promise<{ threadId: string; pid: number }> => {
  const thread = await newChat(e, "night typecheck");
  await openThreadById(e.page, thread.id);
  const turn = await sendRpc(e.page, thread.id, "board-job please");
  expect((await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS)).type).toBe("turn-completed");
  await expect.poll(() => boardJobOf(e, thread.id)?.state, { timeout: UI_MS }).toBe("running");
  const pid = boardJobOf(e, thread.id)!.pid!;
  expect(alive(pid)).toBe(true);
  return { threadId: thread.id, pid };
};

test("aft-602-creating-chat-hears-its-card-needs-the-owner-once", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV);
  const chat = await newChat(e, "plans the export");
  const panel = await openThreadById(e.page, chat.id);
  const turn = await sendRpc(e.page, chat.id, "makecard please");
  expect((await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS)).type).toBe("turn-completed");

  // The card the chat made runs and stops for the owner's decision: its creating chat is told, in one line naming the card and the question…
  const line = new RegExp(`^\\[Aftermath board\\] Card (\\S+ )?“${CARD_TITLE}” needs the owner: ${QUESTION.replace(/[?.*+()[\]]/g, "\\$&")}\\.$`);
  await expect.poll(() => notices(e, chat.id).filter((n) => line.test(n)).length, { timeout: RUN_MS }).toBe(1);
  await expect(panel.locator('[role="log"]').getByTestId("turn-notice").filter({ hasText: line })).toBeVisible({ timeout: UI_MS });
  // …and its agent is woken with it (a short turn, as a finished board job's report).
  await expect.poll(() => sent(e, chat.id).filter((m) => m.startsWith(CREATOR_WAKE)).length, { timeout: TURN_MS }).toBe(1);
  expect(sent(e, chat.id).find((m) => m.startsWith(CREATOR_WAKE))).toContain(QUESTION);
  await screenshot(e.page, "aft-602-creating-chat-hears-its-card-needs-the-owner-once", "notice");

  // Once: the board keeps ticking (the woken turn, the card's own changes), and nothing repeats.
  await sleep(5_000);
  expect(notices(e, chat.id).filter((n) => line.test(n))).toHaveLength(1);
  expect(sent(e, chat.id).filter((m) => m.startsWith(CREATOR_WAKE))).toHaveLength(1);
});

test("aft-602-a-board-job-killed-from-outside-is-reported-died", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setupP13(tr, ENV);
  const { threadId, pid } = await startBoardJob(e);
  const panel = await openThreadById(e.page, threadId);

  // Killed outside the app (out of memory, a kill -9): no exit code.
  process.kill(-pid, "SIGKILL");
  await expect.poll(() => boardJobOf(e, threadId)?.state, { timeout: TURN_MS }).toBe("died");
  expect(boardJobOf(e, threadId)?.reason).toContain("SIGKILL");
  const log = panel.locator('[role="log"]');
  const ended = log.getByTestId("job-ended");
  await expect(ended).toHaveText(/^sleep 120 stopped by itself after \d+s$/, { timeout: UI_MS });
  await ended.getByTestId("job-ended-toggle").click();
  await expect(ended).toContainText("It was killed (SIGKILL");
  await expect(ended).toContainText("It printed nothing");
  await expect(panel.getByTestId("background-job")).toHaveCount(0, { timeout: UI_MS });
  // The chat is woken with the result, never left silent.
  // The turn is the server's own (AFT-573): no message of the owner's, only the agent's answer, which echoes it here.
  await expect(log.getByText(JOB_WAKE)).toHaveCount(1, { timeout: TURN_MS });
  expect(sent(e, threadId).filter((m) => m.startsWith(JOB_WAKE))).toHaveLength(0);
  await screenshot(e.page, "aft-602-a-board-job-killed-from-outside-is-reported-died", "died");
});

test("aft-602-a-board-job-the-app-quit-ended-is-reported-died-after-restart", async () => {
  test.setTimeout(TURN_MS * 6);
  const first = await setupP13(tr, ENV);
  const { threadId, pid } = await startBoardJob(first);

  // The app quits under the job (an update, a restart): its job ends with it.
  const e = await relaunchP13(tr, first);
  await expect.poll(() => alive(pid), { timeout: UI_MS }).toBe(false);
  await expect.poll(() => boardJobOf(e, threadId)?.state, { timeout: TURN_MS }).toBe("died");
  // A clean quit stops it (and says so); a quit that left it running has the next start stop it.
  const why = /^(the app quit or restarted while it ran|it was still running when the app started again)/;
  expect(boardJobOf(e, threadId)?.reason).toMatch(why);

  const panel = await openThreadById(e.page, threadId);
  const line = /Background job 'sleep 120' died: (the app quit or restarted while it ran|it was still running when the app started again)/;
  const ended = panel.locator('[role="log"]').getByTestId("job-ended");
  await expect(ended).toHaveText(/^sleep 120 stopped by itself after /, { timeout: UI_MS });
  await ended.getByTestId("job-ended-toggle").click();
  await expect(ended).toContainText(/The app quit or restarted while it ran|It was still running when the app started again/);
  expect(notices(e, threadId).filter((n) => line.test(n))).toHaveLength(1);
  await expect(panel.getByTestId("background-job")).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "aft-602-a-board-job-the-app-quit-ended-is-reported-died-after-restart", "died-after-restart");
});
