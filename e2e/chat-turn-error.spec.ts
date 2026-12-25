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
import { dirname } from "node:path";
import { rmSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("chat-turn-error");

const UI_TIMEOUT_MS = 10_000;
/** Mirrors `SESSION_ERROR_COPY` / `NO_REPLY_COPY` in apps/web/src/chat/turn-end.ts. */
const SESSION_ERROR = "Claude stopped before finishing";
const NO_REPLY = "Claude ended without a reply";
/** e2e/fixtures/agent/turn-fail-once.json: fails mid-turn the first time, answers on the retry. */
const FAIL_PROMPT = "turn-fail-once";
/** The same, in plain words, as the card says it. */
const FAIL_REASON = "The service had a problem.";
const FAIL_MESSAGE = "API Error: 500 Internal server error";
const RECOVERED = "Recovered: the tabs are in.";

let apps: Launched[] = [];
let tempDirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

/** A launched chat app with one project added and its draft open. */
async function chatWithProject(): Promise<Page> {
  const launched = await launchChat();
  apps.push(launched);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  return launched.page;
}

const lastTurn = (page: Page) => page.locator("[data-turn-state]").last();
const failedGlyph = (page: Page) => page.getByTestId("thread-row").first().locator('[data-status-glyph="failed"]');

test("chat-turn-error-shows-reason-and-retry", async () => {
  const page = await chatWithProject();
  await send(page, FAIL_PROMPT);
  // The reason, in place under the owner's message, and Retry.
  const error = page.getByTestId("turn-error");
  await expect(error).toHaveText(`${SESSION_ERROR}${FAIL_REASON}`, { timeout: UI_TIMEOUT_MS });
  // The agent's own words are one click away.
  await page.getByTestId("turn-error-details-toggle").click();
  await expect(page.getByTestId("turn-error-details")).toContainText(FAIL_MESSAGE);
  await expect(error).toHaveAttribute("data-kind", "failed");
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "failed");
  await expect(page.getByTestId("message-user-text")).toHaveText(FAIL_PROMPT);
  const retry = page.getByTestId("turn-retry");
  await expect(retry).toBeVisible();
  // The sidebar row: ⊗.
  await expect(failedGlyph(page)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "chat-turn-error-shows-reason-and-retry", "failed");

  // Retry sends the same message again; this time the agent answers.
  await retry.click();
  await expect(page.getByTestId("message-user-text")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("message-user-text").last()).toHaveText(FAIL_PROMPT);
  await expect(page.getByText(RECOVERED)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  // The failed turn keeps its marker; only the last turn offers Retry, and it replied.
  await expect(page.getByTestId("turn-error")).toHaveCount(1);
  await expect(page.getByTestId("turn-retry")).toHaveCount(0);
  await expect(failedGlyph(page)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "chat-turn-error-shows-reason-and-retry", "retried");
});

// The limit's own card: which limit, and a Continue that waits for it to open (the queue holds it,
// `message-queue.test.ts` has the waiting itself). Send now goes before the time.
test("chat-limit-reached-continues-when-it-opens", async () => {
  const page = await chatWithProject();
  await send(page, "turn-limit");
  await expect(page.getByTestId("turn-end-title")).toContainText("has reached its 5-hour limit", { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-end-text")).toContainText("It opens again at");
  await expect(page.getByTestId("turn-continue")).toHaveCount(0);
  await screenshot(page, "chat-limit-reached-continues-when-it-opens", "card");
  await page.getByTestId("turn-continue-at").click();
  await expect(page.getByTestId("queue-waits")).toContainText("Goes on at", { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("queued-message-text")).toHaveText("Continue where you left off.");
  await expect(page.getByTestId("turn-continue-at")).toHaveCount(0);
  await expect(page.getByTestId("message-user-text")).toHaveCount(1);
  await screenshot(page, "chat-limit-reached-continues-when-it-opens", "waiting");
  await page.getByTestId("queue-send-now").click();
  await expect(page.getByTestId("message-user-text")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("queued-messages")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
});

test("chat-turn-without-reply-says-so", async () => {
  const page = await chatWithProject();
  // The agent thinks, then the turn completes with no text and no tool call: the screenshot's case.
  await send(page, "turn-no-reply");
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  const marker = page.getByTestId("turn-error");
  await expect(marker).toHaveText(NO_REPLY, { timeout: UI_TIMEOUT_MS });
  await expect(marker).toHaveAttribute("data-kind", "no-reply");
  await expect(page.getByTestId("turn-retry")).toBeVisible();
  await expect(failedGlyph(page)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "chat-turn-without-reply-says-so", "no-reply");
});

test("chat-turn-no-response-requested-is-no-reply-in-chat-and-sidebar", async () => {
  const page = await chatWithProject();
  // The card's 2026-12-15 case: the turn completes with only the CLI's "No response requested."
  // The chat and the sidebar row must agree: no reply, with Retry, and ⊗ (not a hollow dot).
  await send(page, "turn-no-response");
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  const marker = page.getByTestId("turn-error");
  await expect(marker).toHaveText(NO_REPLY, { timeout: UI_TIMEOUT_MS });
  await expect(marker).toHaveAttribute("data-kind", "no-reply");
  await expect(page.getByTestId("turn-retry")).toBeVisible();
  await expect(failedGlyph(page)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "chat-turn-no-response-requested-is-no-reply-in-chat-and-sidebar", "no-response");
});
