// A chat turn that ends without a reply says so (owner, 2026-12-15: "oturum bazen hata veriyor.
// Onu göstermiyorsun sanırım." — a message got no answer and the chat showed nothing), on the real
// built app with the scripted agent.
//
// How this can fail (written before the code):
// - a turn the agent fails mid-way shows no reason under the owner's message, or no Retry;
// - Retry does not send the same message again, or the old marker stays after the retry replied;
// - the sidebar row keeps a hollow dot for a chat whose last turn errored, or keeps ⊗ after Retry;
// - a turn that completes with nothing from the agent (reasoning only) stays silent, as in the
//   owner's screenshot.
import { expect, test } from "@playwright/test";
import { sendAndWait } from "./helpers/phase10";
import { disposeTracker, newTracker, openThreadPanel, p11, setupP10, threadOf, UI_MS } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
/** Mirrors `SESSION_ERROR_COPY` / `NO_REPLY_COPY` in apps/web/src/chat/turn-end.ts. */
const SESSION_ERROR = "The session ended with an error";
const NO_REPLY = "The session ended without a reply";
const FAIL_PROMPT = "turn-fail-once";
const FAIL_MESSAGE = "API Error: 500 Internal server error";

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

test("chat-turn-error-shows-reason-and-retry", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  const title = "turn error";
  const thread = await threadOf(e.page, e.projectId, title);
  const panel = await openThreadPanel(e.page, thread);
  const row = e.page.getByTestId("thread-row").filter({ hasText: title }).first();

  const end = await sendAndWait(e.page, e.dataDir, panel, thread.id, FAIL_PROMPT);
  expect(end.type).toBe("turn-failed");
  // The reason, in place under the owner's message, and Retry.
  const error = panel.getByTestId("turn-error");
  await expect(error).toHaveText(`${SESSION_ERROR}: ${FAIL_MESSAGE}`, { timeout: UI_MS });
  await expect(error).toHaveAttribute("data-kind", "failed");
  await expect(panel.getByTestId("message-user-text")).toHaveText(FAIL_PROMPT);
  const retry = panel.getByTestId("turn-retry");
  await expect(retry).toBeVisible();
  // The sidebar row: ⊗.
  await expect(row.locator('[data-status-glyph="failed"]')).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "chat-turn-error-shows-reason-and-retry", "failed");

  // Retry sends the same message again; this time the agent answers.
  await retry.click();
  await expect(panel.getByTestId("message-user-text")).toHaveCount(2, { timeout: UI_MS });
  await expect(panel.getByTestId("message-user-text").last()).toHaveText(FAIL_PROMPT);
  await expect(panel.getByText("Recovered: the tabs are in.")).toBeVisible({ timeout: UI_MS });
  // The failed turn keeps its marker; only the last turn offers Retry, and it replied.
  await expect(panel.getByTestId("turn-error")).toHaveCount(1);
  await expect(panel.getByTestId("turn-retry")).toHaveCount(0);
  await expect(row.locator('[data-status-glyph="failed"]')).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "chat-turn-error-shows-reason-and-retry", "retried");
});

test("chat-turn-without-reply-says-so", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  const title = "no reply";
  const thread = await threadOf(e.page, e.projectId, title);
  const panel = await openThreadPanel(e.page, thread);
  const row = e.page.getByTestId("thread-row").filter({ hasText: title }).first();

  // The agent thinks, then the turn completes with no text and no tool call: the screenshot's case.
  const end = await sendAndWait(e.page, e.dataDir, panel, thread.id, "turn-no-reply");
  expect(end.type).toBe("turn-completed");
  const marker = panel.getByTestId("turn-error");
  await expect(marker).toHaveText(NO_REPLY, { timeout: UI_MS });
  await expect(marker).toHaveAttribute("data-kind", "no-reply");
  await expect(panel.getByTestId("turn-retry")).toBeVisible();
  await expect(row.locator('[data-status-glyph="failed"]')).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "chat-turn-without-reply-says-so", "no-reply");
});
