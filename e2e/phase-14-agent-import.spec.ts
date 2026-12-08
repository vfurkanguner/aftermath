import { execFileSync } from "node:child_process";
import { rmSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { writeFixtureSession } from "../packages/server/src/test-support/outside-session-fixture";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { p14 } from "./helpers/phase14";
import { addProject, FIXTURES_DIR, makeGitRepo, realPath } from "./helpers/project";

/*
 * Agent import (spec 2026-12-06-agent-import-design.md), on the real built app (scripted agent).
 * The fixture transcripts sit in the default account's config dir (the scratch home's
 * `~/.claude`), written as the CLI writes them; the app reads them only through the SDK.
 *  - agent-import-continue-in-place: an idle terminal session is listed in the From terminal panel
 *    (the sidebar's one entry under Usage, grouped by project), its preview masks the secret it holds, and Continue in Aftermath opens a chat
 *    with its history and the "from terminal" chip that resumes the same session; the session
 *    leaves the list.
 *  - agent-import-elsewhere-and-retry: a session that ran in another git worktree of the repo is
 *    listed but disabled, saying where it ran; and an import that fails keeps the preview, shows
 *    the error and lets Continue be pressed again, which then succeeds.
 *  - agent-import-live-forks: a session written just now shows the live dot, and Continue forks it:
 *    the chat resumes a copy and says so.
 */

const { screenshot, record, writeReport } = p14;

const CONNECT_MS = 20_000;
const UI_MS = 15_000;
/** A fake GitHub token, built so no literal in the source matches the secret patterns. */
const SECRET = "ghp" + "_" + "a1B2c3D4e5".repeat(3) + "f6G7h8";
const IDLE_ID = "5f2d7c1e-0a1b-4c2d-8e3f-102030405060";
const LIVE_ID = "5f2d7c1e-0a1b-4c2d-8e3f-102030405061";
const SIBLING_ID = "5f2d7c1e-0a1b-4c2d-8e3f-102030405062";
const RETRY_ID = "5f2d7c1e-0a1b-4c2d-8e3f-102030405063";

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

/** A launched app on a scratch home with one project; the home's `~/.claude` is the default account's. */
const setup = async () => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const home = join(root, "home");
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR }, { dataDir, home });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  await addProject(launched, repo);
  return { launched, page: launched.page, dataDir, configDir: join(home, ".claude"), cwd: realPath(repo), repo };
};

const threadRow = (dataDir: string, threadId: string) => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db
      .prepare("SELECT agent_session_id AS s, origin_session_id AS o, origin FROM threads WHERE id = ?")
      .get(threadId) as { s: string; o: string; origin: string } | undefined;
  } finally {
    db.close();
  }
};

const importedRows = (dataDir: string, threadId: string): number => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND imported = 1").get(threadId) as { n: number }).n;
  } finally {
    db.close();
  }
};

test("agent-import-continue-in-place", async () => {
  test.setTimeout(120_000);
  const t = "agent-import-continue-in-place";
  const { page, dataDir, configDir, cwd } = await setup();
  const file = writeFixtureSession({ configDir, cwd, sessionId: IDLE_ID, prompt: `Deploy with ${SECRET}`, reply: "Deployed to staging.", branch: "main" });
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  utimesSync(file, hourAgo, hourAgo);

  await page.getByTestId("open-from-terminal").click();
  const row = page.locator(`[data-testid="from-terminal-row"][data-session-id="${IDLE_ID}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  await expect(row).toContainText("Deploy with ghp_…");
  await expect(row).not.toContainText(SECRET);
  await expect(row.getByTestId("from-terminal-live")).toHaveCount(0);
  await screenshot(page, t, "list");

  await row.click();
  const preview = page.getByTestId("from-terminal-preview");
  await expect(preview).toBeVisible({ timeout: UI_MS });
  await expect(preview.getByTestId("preview-user")).toContainText("Deploy with ghp_…", { timeout: UI_MS });
  await expect(preview.getByTestId("preview-tool")).toContainText("Bash");
  await expect(preview.getByTestId("preview-text").last()).toContainText("Deployed to staging.");
  await expect(preview.getByTestId("from-terminal-preview-note")).toContainText("1 secret masked");
  await expect(preview).not.toContainText(SECRET);
  await screenshot(page, t, "preview");

  await preview.getByTestId("from-terminal-continue").click();
  await expect(preview).toHaveCount(0, { timeout: UI_MS });
  const panel = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("chat-terminal-badge") });
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(panel).toContainText("Deployed to staging.", { timeout: UI_MS });
  await expect(panel).not.toContainText(SECRET);
  const threadId = await panel.getAttribute("data-thread-id");
  expect(threadId).not.toBeNull();
  await expect(page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).getByTestId("thread-terminal-glyph")).toBeVisible();
  // In place: the chat's next turn resumes the very session.
  expect(threadRow(dataDir, threadId!)).toEqual({ s: IDLE_ID, o: IDLE_ID, origin: "terminal" });
  expect(importedRows(dataDir, threadId!)).toBeGreaterThan(0);
  await screenshot(page, t, "imported");

  // The session left the list (it is linked to the chat now).
  await page.getByTestId("open-from-terminal").click();
  await expect(page.getByTestId("from-terminal-empty")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("from-terminal-count")).toHaveCount(0);
});

test("agent-import-live-forks", async () => {
  test.setTimeout(120_000);
  const t = "agent-import-live-forks";
  const { page, dataDir, configDir, cwd } = await setup();
  writeFixtureSession({ configDir, cwd, sessionId: LIVE_ID, prompt: "Refactor the parser", reply: "Still working on it.", at: new Date() });

  await page.getByTestId("open-from-terminal").click();
  const row = page.locator(`[data-testid="from-terminal-row"][data-session-id="${LIVE_ID}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  await expect(row.getByTestId("from-terminal-live")).toBeVisible();
  await row.click();
  const preview = page.getByTestId("from-terminal-preview");
  await expect(preview.getByTestId("from-terminal-preview-note")).toContainText("continue a copy", { timeout: UI_MS });
  await screenshot(page, t, "preview");

  await preview.getByTestId("from-terminal-continue").click();
  const panel = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("chat-terminal-badge") });
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("turn-notice")).toContainText("continues a copy of it", { timeout: UI_MS });
  const threadId = await panel.getAttribute("data-thread-id");
  const stored = threadRow(dataDir, threadId!);
  expect(stored?.o).toBe(LIVE_ID);
  expect(stored?.s).not.toBe(LIVE_ID);
  expect(stored?.s).toMatch(/^[0-9a-f-]{36}$/);
  await screenshot(page, t, "forked");
});

test("agent-import-elsewhere-and-retry", async () => {
  test.setTimeout(120_000);
  const t = "agent-import-elsewhere-and-retry";
  const { page, dataDir, configDir, cwd, repo } = await setup();
  // A sibling git worktree of the project's repo, as `git worktree add ../<repo>-feat` makes it.
  const sibling = join(dirname(repo), `${basename(repo)}-feat`);
  execFileSync("git", ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid", "worktree", "add", "-q", "-b", "feat", sibling], { cwd: repo });
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(writeFixtureSession({ configDir, cwd: realPath(sibling), sessionId: SIBLING_ID, prompt: "Feature work", reply: "Done in feat.", branch: "feat" }), old, old);
  const retryFile = writeFixtureSession({ configDir, cwd, sessionId: RETRY_ID, prompt: "Tidy the README", reply: "Tidied." });
  utimesSync(retryFile, old, old);

  await page.getByTestId("open-from-terminal").click();
  const siblingRow = page.locator(`[data-testid="from-terminal-row"][data-session-id="${SIBLING_ID}"]`);
  await expect(siblingRow).toBeVisible({ timeout: UI_MS });
  await expect(siblingRow).toBeDisabled();
  await expect(siblingRow.getByTestId("from-terminal-elsewhere")).toHaveText(
    `Started in another worktree (../${basename(repo)}-feat); open that folder as a project to continue.`,
  );
  await screenshot(page, t, "elsewhere");

  const row = page.locator(`[data-testid="from-terminal-row"][data-session-id="${RETRY_ID}"]`);
  await row.click();
  const preview = page.getByTestId("from-terminal-preview");
  await expect(preview.getByTestId("preview-user")).toContainText("Tidy the README", { timeout: UI_MS });
  // The transcript goes away before Continue: the import fails, the preview stays.
  rmSync(retryFile);
  await preview.getByTestId("from-terminal-continue").click();
  await expect(preview.getByTestId("from-terminal-import-error")).toHaveText("Could not continue this session. Try again.", { timeout: UI_MS });
  await expect(preview.getByTestId("preview-user")).toContainText("Tidy the README");
  await expect(preview.getByTestId("from-terminal-continue")).toBeEnabled();
  await screenshot(page, t, "import-failed");
  // Back again: the same button continues it.
  utimesSync(writeFixtureSession({ configDir, cwd, sessionId: RETRY_ID, prompt: "Tidy the README", reply: "Tidied." }), old, old);
  await preview.getByTestId("from-terminal-continue").click();
  await expect(preview).toHaveCount(0, { timeout: UI_MS });
  const panel = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("chat-terminal-badge") });
  await expect(panel).toContainText("Tidied.", { timeout: UI_MS });
  const threadId = await panel.getAttribute("data-thread-id");
  expect(threadRow(dataDir, threadId!)).toEqual({ s: RETRY_ID, o: RETRY_ID, origin: "terminal" });
  // Nothing was made for the sibling worktree's session.
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    expect((db.prepare("SELECT COUNT(*) AS n FROM threads WHERE origin_session_id = ?").get(SIBLING_ID) as { n: number }).n).toBe(0);
  } finally {
    db.close();
  }
});
