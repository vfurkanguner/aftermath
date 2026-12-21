// AFT-586: `/loop` fill-in for agents without their own `/loop` (Codex, Antigravity, Muse),
// with Claude Code's syntax.
// - In a Codex chat: `/` lists `/loop` as `fill-in`; `/loop 1m say hi` fires two turns in the same
//   chat as the fake scheduler clock advances, shows the chat header loop chip, and Stop ends it.
// - In a Claude chat: `/` lists `/loop` as `builtin` (never `fill-in`), and `/loop 1m say hi`
//   reaches Claude unchanged with no Aftermath loop started.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { assistantMessages } from "./helpers/phase10";
import { openThreadPanel } from "./helpers/phase11";
import { p14 } from "./helpers/phase14";
import { FIXTURES_DIR, makeGitRepo } from "./helpers/project";

const { screenshot, record, writeReport } = p14;

const CONNECT_MS = 20_000;
const UI_MS = 15_000;

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];

test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.app.close().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const r of roots) removeTempRoot(r);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});
test.afterAll(() => writeReport());

test("aft-586-loop-fill-in-codex-two-turns-and-stop-claude-untouched", async () => {
  test.setTimeout(120_000);
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const clockDir = mkdtempSync(join(tmpdir(), "aftermath-loop-clock-"));
  dirs.push(clockDir);
  const clockFile = join(clockDir, "offset");
  // Pin the scheduler clock to :05 past a minute boundary so real seconds cannot cross `:00` mid-assertion.
  const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 5_000;
  const setClock = (ms: number) => writeFileSync(clockFile, String(Math.round(ms - Date.now())));
  setClock(baseMs);

  const launched = await launchApp(
    {
      AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
      AFTERMATH_TEST_SCHEDULER_CLOCK_FILE: clockFile,
      AFTERMATH_TEST_SCHEDULER_TICK_MS: "300",
    },
    { dataDir },
  );
  apps.push(launched);
  const page = launched.page;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  const added = await rawRpc(page, "AddProject", { path: repo });
  expect(added.ok).toBe(true);
  const projectId = (added as { ok: true; value: { id: string } }).value.id;

  // 1. Codex chat: `/loop` is offered as Aftermath's fill-in.
  const codexCreated = await rawRpc(page, "CreateThread", {
    projectId,
    agent: "codex",
    model: "default",
    permissionMode: "auto",
    title: "Codex loop chat",
  });
  expect(codexCreated.ok).toBe(true);
  const codexThreadId = (codexCreated as { ok: true; value: { id: string } }).value.id;
  const codexPanel = await openThreadPanel(page, { id: codexThreadId, title: "Codex loop chat" });
  const input = codexPanel.getByTestId("composer-input");

  await input.click();
  await page.keyboard.type("/");
  const menu = codexPanel.getByTestId("command-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await expect(menu.locator('[data-testid="command-option"][data-command="loop"]')).toHaveAttribute("data-source", "fill-in");
  await page.keyboard.press("Escape");

  // Send `/loop 1m say hi`: first turn runs right away in this chat and loop chip appears.
  const replies = assistantMessages(codexPanel).filter({ hasText: "You said: say hi" });
  await input.fill("/loop 1m say hi");
  await codexPanel.getByTestId("composer-send").click();
  await expect(codexPanel.getByTestId("turn-notice").filter({ hasText: /^Loop started:/ })).toBeVisible({ timeout: UI_MS });
  await expect(replies).toHaveCount(1, { timeout: UI_MS });

  const chip = codexPanel.getByTestId("chat-loop-chip");
  await expect(chip).toBeVisible({ timeout: UI_MS });
  await expect(chip).toHaveAttribute("data-loop-mode", "interval");
  await expect(chip).toHaveAttribute("data-loop-enabled", "true");

  // Advance scheduler clock by 65 s -> second turn fires in the same Codex chat.
  setClock(baseMs + 65_000);
  await expect(replies).toHaveCount(2, { timeout: UI_MS });
  await screenshot(page, "aft-586-loop-fill-in", "codex-two-turns");

  // Stop the loop from the header chip -> chip disappears and advancing clock fires no 3rd turn.
  await chip.click();
  await page.getByTestId("chat-loop-stop").click();
  await expect(chip).toHaveCount(0, { timeout: UI_MS });

  setClock(baseMs + 200_000);
  await page.waitForTimeout(1_200);
  await expect(replies).toHaveCount(2);

  // 2. Claude chat: `/loop` stays Claude's built-in and is NOT taken over by Aftermath.
  const claudeCreated = await rawRpc(page, "CreateThread", {
    projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "Claude loop chat",
  });
  expect(claudeCreated.ok).toBe(true);
  const claudeThreadId = (claudeCreated as { ok: true; value: { id: string } }).value.id;
  const claudePanel = await openThreadPanel(page, { id: claudeThreadId, title: "Claude loop chat" });
  const claudeInput = claudePanel.getByTestId("composer-input");

  await claudeInput.click();
  await page.keyboard.type("/");
  const claudeMenu = claudePanel.getByTestId("command-menu");
  await expect(claudeMenu).toBeVisible({ timeout: UI_MS });
  await expect(claudeMenu.locator('[data-testid="command-option"][data-command="loop"]')).toHaveAttribute("data-source", "builtin");
  await page.keyboard.press("Escape");

  await claudeInput.fill("/loop 1m say hi");
  await claudePanel.getByTestId("composer-send").click();
  await expect(assistantMessages(claudePanel)).toHaveCount(1, { timeout: UI_MS });
  await expect(assistantMessages(claudePanel).nth(0)).toHaveText("You said: /loop 1m say hi", { timeout: UI_MS });
  await expect(claudePanel.getByTestId("chat-loop-chip")).toHaveCount(0);
});
