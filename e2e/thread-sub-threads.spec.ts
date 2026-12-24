// The threads a thread hands work to: the card that lists them, the panel beside it, their own page.
//
// How this can fail (written before the code):
// - the card says a thread is done while it works, or counts it before it ended;
// - Allow answers another thread's request, or the buttons stay after the answer;
// - a row opens the thread in place of its parent, or the panel's composer writes to the parent;
// - the sub-thread's own page does not say where it came from, or the link leads elsewhere.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { setBoardSettings } from "./helpers/pipeline";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("thread-sub-threads");
const tr = newP13Tracker();
const TURN_MS = 60_000;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const newThread = async (e: P13Env, title: string, permissionMode = "auto"): Promise<string> =>
  (await rpcValue<{ id: string }>(e.page, "CreateThread", { projectId: e.projectId, agent: "claude", model: "default", permissionMode, title })).id;
const side = (page: Page) => page.getByTestId("side-thread");

test("sub-threads-of-a-turn", async () => {
  test.setTimeout(3 * TURN_MS);
  const t = "sub-threads-of-a-turn";
  const e = await setupP13(tr, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }));
  const threadId = await newThread(e, "Compare the two models");
  const panel = await openThreadById(e.page, threadId);
  const turnId = await sendRpc(e.page, threadId, "compare-models please");

  const card = panel.getByTestId("sub-threads");
  const row = (title: string) => card.getByTestId("subagent-group").filter({ hasText: title });
  await expect(card.getByTestId("subagent-group")).toHaveCount(3, { timeout: TURN_MS });
  await expect(row("Run it on GPT-5.5")).toHaveAttribute("data-run-state", "done", { timeout: TURN_MS });
  await expect(row("Run it on GPT-5.5").getByTestId("sub-thread-note")).toHaveText("All 4 questions answered. 3 of them well.");
  await expect(row("Run it on Opus").getByTestId("sub-thread-note")).toHaveText("Answering question 4 of 4");
  await expect(row("Run it on Opus").getByRole("progressbar")).toHaveAttribute("aria-valuenow", "3");
  await expect(panel.getByTestId("turn-running")).toContainText("1 of 3 done");
  await screenshot(e.page, t, "working");

  await row("Run it on Opus").getByTestId("sub-thread-open").click();
  await expect(side(e.page).getByTestId("subagent-prompt")).toContainText("Answer the 4 support questions on Opus.");
  await expect(row("Run it on Opus").getByTestId("sub-thread-open")).toHaveAttribute("aria-expanded", "true");
  await screenshot(e.page, t, "beside");

  expect((await waitTurnEnd(e.dataDir, threadId, turnId, TURN_MS)).type).toBe("turn-completed");
  await expect(side(e.page).getByTestId("subagent-report")).toContainText("4 of them well.");
  // Ended: one line, which opens to the same rows.
  const fold = panel.getByTestId("sub-threads-toggle");
  await expect(fold).toHaveText(/^3 threads, all done in \d+s$/);
  await expect(card).toHaveCount(0);
  await screenshot(e.page, t, "done");
  await fold.click();
  await expect(card.getByTestId("subagent-group")).toHaveCount(3);
});

test("sub-thread-needs-you-and-own-page", async () => {
  const t = "sub-thread-needs-you-and-own-page";
  const e = await setupP13(tr, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: resolve(FIXTURES, "phase-13-tools") }));
  await setBoardSettings(e.page, { autoPipeline: false });
  // Its sub-threads take its mode: each command asks.
  const parentId = await newThread(e, "Compare the two models", "ask");
  const panel = await openThreadById(e.page, parentId);
  const turnId = await sendRpc(e.page, parentId, "subchat-ask-make please");
  await panel.getByTestId("approval-approve").click();
  await waitTurnEnd(e.dataDir, parentId, turnId, TURN_MS);

  const row = panel.getByTestId("sub-threads").getByTestId("sub-thread");
  await expect(row).toHaveAttribute("data-run-state", "needs-you", { timeout: TURN_MS });
  await expect(panel.getByTestId("sub-threads-status")).toHaveText("Waiting for your answer");
  const childId = (await row.getAttribute("data-thread-id"))!;
  await screenshot(e.page, t, "needs-you");
  await row.getByTestId("sub-thread-allow").click();
  await expect(row.getByTestId("sub-thread-allow")).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(() => storedEvents(e.dataDir, childId).some((ev) => ev.type === "approval-resolved")).toBe(true);
  await expect.poll(() => storedEvents(e.dataDir, childId).some((ev) => ev.type === "turn-completed"), { timeout: TURN_MS }).toBe(true);

  // Beside its parent, with a composer of its own.
  if ((await panel.getByTestId("sub-threads").count()) === 0) await panel.getByTestId("sub-threads-toggle").click();
  await row.getByTestId("sub-thread-open").click();
  const input = side(e.page).getByTestId("side-thread-input");
  await input.fill("echo hello from beside");
  await screenshot(e.page, t, "beside");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(side(e.page).getByTestId("message-user-text").last()).toContainText("echo hello from beside", { timeout: UI_MS });
  expect(JSON.stringify(storedEvents(e.dataDir, parentId))).not.toContain("hello from beside");

  // Its own page says where it came from, and leads back.
  await e.page.getByTestId("side-thread-page").click();
  const page = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${childId}"]`);
  await expect(page.getByTestId("from-parent")).toHaveText("From Compare the two models", { timeout: UI_MS });
  await expect(page.getByTestId("chat-parent")).toHaveText("Compare the two models");
  // The side panel made room: the page takes the window's width.
  await expect(e.page.getByTestId("side-thread")).toHaveCount(0);
  await expect.poll(async () => (await page.boundingBox())!.width, { timeout: UI_MS }).toBeGreaterThan(1_000);
  await screenshot(e.page, t, "own-page");
  await page.getByTestId("from-parent").click();
  await expect(e.page.locator(`[data-testid="chat-panel"][data-thread-id="${parentId}"]`)).toBeVisible();
});
