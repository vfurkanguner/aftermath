import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { joinedRows, liveSideTerminal, sideTabsOf, sideTerminal } from "./helpers/phase11";
import { p14 } from "./helpers/phase14";
import { addProjectRpc, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";

/*
 * Card AFT-548: an agent's terminal (`aftermath-terminal`'s `terminal_open`) for what the owner must
 * type themselves (a password, 2FA, an ssh host-key prompt) goes through the shared side-panel
 * reveal, on the real built app with the scripted agent (`e2e/fixtures/agent/side-reveal-terminal`).
 *  - terminal-open-reveals-panel: with the column closed, `terminal_open` opens it on a Terminal tab
 *    attached to the agent's shell, its command typed at the prompt and never run; open on another
 *    tab (Browser), it switches; `show: false` leaves the column alone; a command with a Return is
 *    refused and nothing runs; run while the owner is in another chat, the owner's toggle shows a
 *    hint naming the agent's chat, which goes there with the column open on the Terminal tab.
 */

const { screenshot, record } = p14;
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "fixtures/agent/side-reveal-terminal");
const TOOL = "mcp__aftermath-terminal__terminal_open";
const CONNECT_MS = 20_000;
const UI_MS = 15_000;
const TURN_MS = 60_000;
/** The fixture's command, as typed; run, it would print `AFTERMATH_42`. */
const TYPED = "echo AFTERMATH_$((6*7))";

let apps: Launched[] = [];
let dirs: string[] = [];
let roots: string[] = [];

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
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

type Outcome = { name: string; output: string; isError: boolean };

const turn = async (launched: Launched, threadId: string, prompt: string): Promise<Outcome[]> => {
  const turnId = await sendRpc(launched.page, threadId, prompt);
  await waitTurnEnd(launched.dataDir, threadId, turnId, TURN_MS);
  const events = storedEvents(launched.dataDir, threadId).filter((e) => e.turnId === turnId);
  const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
  return events
    .filter((e) => e.type === "tool-call")
    .map((e) => {
      const r = results.get(String(e.body.toolCallId));
      return { name: String(e.body.name), output: String(r?.output ?? ""), isError: r?.isError === true };
    });
};

const columnOpen = async (page: Page): Promise<boolean> => (await page.getByTestId("side-panel").getAttribute("data-open")) === "true";
const closeColumn = async (page: Page): Promise<void> => {
  if (await columnOpen(page)) await page.getByTestId("toggle-side-panel").click();
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(false);
};
const selectedKind = async (page: Page): Promise<string | null> => (await sideTabsOf(page)).find((t) => t.selected)?.kind ?? null;
const terminalOf = (output: string): string => /\[terminal:([A-Za-z0-9_-]+)\]/.exec(output)?.[1] ?? "";

test("terminal-open-reveals-panel", async () => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir });
  apps.push(launched);
  const page = launched.page;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  const projectId = await addProjectRpc(page, repo);
  const thread = await threadOf(page, projectId, "Terminal reveal");
  await openThreadPanel(page, thread);
  await closeColumn(page);

  // Closed column: terminal_open opens it on a Terminal tab showing the agent's shell, the command
  // typed at the prompt and not run.
  const opened = await turn(launched, thread.id, "topen");
  expect(opened.map((c) => c.name)).toEqual([TOOL]);
  expect(opened[0]!.isError, opened[0]!.output).toBe(false);
  const first = terminalOf(opened[0]!.output);
  expect(first, opened[0]!.output).not.toBe("");
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(true);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("terminal");
  expect(await liveSideTerminal(page), "the tab is attached to the agent's shell").toBe(first);
  await expect.poll(() => joinedRows(sideTerminal(page)), { timeout: UI_MS }).toContain(TYPED);
  await page.waitForTimeout(1_000);
  expect(await joinedRows(sideTerminal(page)), "typed, never run").not.toContain("AFTERMATH_42");
  await screenshot(page, "terminal-open-reveals-panel", "typed-at-prompt");

  // Open on another tab (Browser): terminal_open switches back to a Terminal tab.
  await page.getByTestId("side-new-tab").click();
  await page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("browser");
  const again = await turn(launched, thread.id, "topen");
  const second = terminalOf(again[0]!.output);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("terminal");
  expect(await liveSideTerminal(page)).toBe(second);

  // show: false: the column stays closed.
  await closeColumn(page);
  const quiet = await turn(launched, thread.id, "tquiet");
  expect(quiet[0]!.isError, quiet[0]!.output).toBe(false);
  await page.waitForTimeout(2_000);
  expect(await columnOpen(page), "show: false leaves the column closed").toBe(false);

  // A command with a Return is refused: nothing opens, nothing runs.
  const bad = await turn(launched, thread.id, "tbad");
  expect(bad[0]!.isError).toBe(true);
  await page.waitForTimeout(1_000);
  expect(existsSync(join(repo, "REVEAL_RAN"))).toBe(false);
  expect(await columnOpen(page)).toBe(false);

  // The owner is in another chat: their column stays closed, their toggle names the agent's chat.
  const other = await threadOf(page, projectId, "Owner typing here");
  await openThreadPanel(page, other);
  await turn(launched, thread.id, "topen");
  await page.waitForTimeout(2_000);
  expect(await columnOpen(page), "the owner's chat keeps its column").toBe(false);
  const hint = page.getByTestId("side-reveal-hint");
  await expect(hint).toHaveText("Agent opened Terminal in Terminal reveal", { timeout: UI_MS });
  await expect(hint).toHaveAttribute("data-chat", thread.id);
  await screenshot(page, "terminal-open-reveals-panel", "hint-elsewhere");
  await hint.click();
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(true);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("terminal");
  await expect(hint).toHaveCount(0);
});
