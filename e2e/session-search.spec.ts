import { utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { writeFixtureSession } from "../packages/server/src/test-support/outside-session-fixture";
import { openColumn, openThreadPanel, p11, setupP10, setWindowSize, threadOf, UI_MS, WIDE_WINDOW, disposeTracker, newTracker } from "./helpers/phase11";
import { closeSettings, openSettings } from "./helpers/phase9";
import { realPath } from "./helpers/project";

/*
 * Agent session search (card 2026-12-14), on the real built app (scripted agent). The fixture
 * transcripts sit in the scratch home's `~/.claude` (the default account's), read only through the
 * SDK.
 *  - session-search-enable-find-continue-disable: the Agent Session History side tab asks once;
 *    Enable indexes the terminal sessions, a search finds the seeded one with its hit marked, the
 *    result opens the read-only preview and Continue in Aftermath opens the chat; turning it off in
 *    Settings › Agent Session Search deletes the outside rows and their results are gone, while
 *    Aftermath's own chats stay searchable.
 */

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const FOUND_MS = 30_000;
const CONTINUE_ID = "6a2d7c1e-0a1b-4c2d-8e3f-102030405070";
const OTHER_ID = "6a2d7c1e-0a1b-4c2d-8e3f-102030405071";

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const outsideRows = (dataDir: string): number => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return (
      db.prepare("SELECT COUNT(*) AS n FROM search_entries WHERE kind IN ('outside-session', 'outside-turn')").get() as { n: number }
    ).n;
  } finally {
    db.close();
  }
};

/** Opens the chat's column on its Agent Session History tab (a new one the first time). */
async function openHistory(page: Page) {
  await openColumn(page);
  const existing = page.locator('[data-testid="side-tab"][data-kind="history"]');
  if ((await existing.count()) > 0) await existing.first().click();
  else {
    if ((await page.getByTestId("side-kind-card").count()) === 0) await page.getByTestId("side-new-tab").click();
    await page.locator('[data-testid="side-kind-card"][data-kind="history"]').click();
  }
  const tab = page.getByTestId("side-history");
  await expect(tab).toBeVisible({ timeout: UI_MS });
  return tab;
}

/** Searches until a hit of `source` shows (the index fills in the background; Refresh re-reads). */
async function searchUntil(page: Page, query: string, source: string) {
  const tab = page.getByTestId("side-history");
  await tab.getByTestId("session-history-query").fill(query);
  const hit = tab.locator(`[data-testid="session-hit"][data-source="${source}"]`).first();
  await expect(async () => {
    if ((await hit.count()) === 0) await tab.getByTestId("session-history-refresh").click();
    await expect(hit).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: FOUND_MS });
  return hit;
}

test("session-search-enable-find-continue-disable", async () => {
  test.setTimeout(150_000);
  const t = "session-search-enable-find-continue-disable";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const { page } = e;
  const configDir = join(e.h.home, ".claude");
  const cwd = realPath(e.repo);
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  for (const [sessionId, prompt, reply] of [
    [CONTINUE_ID, "Why does the login page hang after sleep?", "Raised the login timeout to 30s and added a retry."],
    [OTHER_ID, "Webhooks drop on wake", "The webhook queue now survives a wake."],
  ] as const) {
    const file = writeFixtureSession({ configDir, cwd, sessionId, prompt, reply, at: hourAgo });
    utimesSync(file, hourAgo, hourAgo);
  }

  const thread = await threadOf(page, e.projectId, "history chat");
  await openThreadPanel(page, thread);
  await openHistory(page);

  // Nothing outside Aftermath is read before the owner opts in.
  const optIn = page.getByTestId("session-search-optin");
  await expect(optIn).toBeVisible({ timeout: UI_MS });
  await expect(optIn).toContainText("Search every agent session");
  expect(outsideRows(e.dataDir)).toBe(0);
  await screenshot(page, t, "opt-in");
  await optIn.getByTestId("session-search-enable").click();
  await expect(optIn).toHaveCount(0, { timeout: UI_MS });

  const hit = await searchUntil(page, "login timeout", "claude-code");
  await expect(hit.getByTestId("session-hit-snippet").locator("mark").first()).toHaveText(/login|timeout/i);
  await expect(hit).toContainText("Claude");
  await expect(hit).toContainText("msgs");
  await screenshot(page, t, "found");

  await hit.click();
  const preview = page.getByTestId("from-terminal-preview");
  await expect(preview).toBeVisible({ timeout: UI_MS });
  await expect(preview.getByTestId("preview-text").last()).toContainText("Raised the login timeout", { timeout: UI_MS });
  await screenshot(page, t, "preview");
  await preview.getByTestId("from-terminal-continue").click();
  await expect(preview).toHaveCount(0, { timeout: UI_MS });
  const chat = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("chat-terminal-badge") });
  await expect(chat).toContainText("Raised the login timeout", { timeout: UI_MS });

  // The other session is still an outside one; turning search off deletes its rows.
  await openThreadPanel(page, thread);
  await openHistory(page);
  await searchUntil(page, "webhook", "claude-code");
  const settings = await openSettings(page, "sessionSearch");
  const toggle = settings.getByTestId("session-search-toggle");
  await expect(toggle).toHaveAttribute("data-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await expect.poll(() => outsideRows(e.dataDir), { timeout: UI_MS }).toBe(0);
  await closeSettings(page);
  // What is indexed, as Settings shows it once the rows are gone (read again on open).
  const reopened = await openSettings(page, "sessionSearch");
  await expect(reopened.getByTestId("session-search-toggle")).toHaveAttribute("data-checked", "false");
  await expect(reopened.getByTestId("session-search-indexed")).toContainText("0 outside sessions", { timeout: UI_MS });
  await screenshot(page, t, "settings-off");
  await closeSettings(page);

  const tab = await openHistory(page);
  await tab.getByTestId("session-history-query").fill("webhook wake");
  await expect(tab.getByTestId("session-history-none")).toBeVisible({ timeout: UI_MS });
  await expect(tab.getByTestId("session-history-outside-off")).toBeVisible();
  // Outside results are gone for the continued session's words too.
  await tab.getByTestId("session-history-query").fill("login timeout");
  await expect(tab.locator('[data-testid="session-hit"][data-source="claude-code"]')).toHaveCount(0, { timeout: UI_MS });
  // Aftermath's own chats stay searchable: this chat, by its title.
  await tab.getByTestId("session-history-query").fill("history chat");
  const own = tab.locator(`[data-testid="session-hit"][data-source="aftermath"][data-hit-id="${thread.id}"]`);
  await expect(own).toBeVisible({ timeout: FOUND_MS });
  await expect(own.getByTestId("session-hit-title")).toHaveText("history chat");
  await expect(tab.locator('[data-testid="session-hit"][data-source="claude-code"]')).toHaveCount(0);
  await screenshot(page, t, "off-results");
});
