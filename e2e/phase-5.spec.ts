import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { groupCount, layoutRow, panelOf, press, waitForSavedLayout } from "./helpers/dock";
import type { Launched } from "./helpers/launch";
import {
  CYCLES,
  installPerfProbes,
  LEAK_HEAP_SLACK_BYTES,
  LEAK_LISTENERS_SLACK,
  LEAK_NODES_SLACK,
  readPerf,
  recordPerf,
  RENDERER_FRAME_P95_MS,
  RENDERER_LONG_TASK_MAX_MS,
  rendererCounters,
  resetPerf,
  SERVER_HEAP_SLACK_BYTES,
  SERVER_LOOP_MAX_MS,
  serverStats,
} from "./helpers/perf";
import { addProject, makeGitRepo, realPath, send, serverPid } from "./helpers/project";
import { createReporter, PERF_TAG } from "./helpers/report";
import { cspViolations } from "./helpers/review";
import {
  launchTerminalApp,
  lineCount,
  openTerminalViaKey,
  pidAlive,
  rawTermSession,
  run,
  terminalPanel,
  terminals,
  terminalTab,
  termLines,
  termText,
  typeIn,
  waitForLine,
  waitForPrompt,
  waitPidsDead,
} from "./helpers/terminal";

/*
 * Phase 5, Task 7: the integrated terminal on the real built app (hidden windows). Evidence holds
 * pids, ids, counts and the fixed markers each test names, never other terminal output.
 * The review pane's tests are in `phase-5-review.spec.ts` (same phase, same report).
 */

const PHASE = "phase-5";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

const UI_TIMEOUT_MS = 10_000;
const RECONNECT_TIMEOUT_MS = 20_000;
/** `TERMINAL_SCROLLBACK_BYTES` (contracts): the replay ring. */
const TERMINAL_SCROLLBACK_BYTES = 262_144;
/** `TERMINAL_INPUT_QUEUE_MAX_BYTES` (contracts): past it a write fails `TerminalBusy`. */
const TERMINAL_INPUT_QUEUE_MAX_BYTES = 1_048_576;
const CLOSE_KILLS_WITHIN_MS = 3_000;
const QUIT_KILLS_WITHIN_MS = 5_000;
const FLOOD_LINES = 200_000;
const FLOOD_DONE_WITHIN_MS = 30_000;
const TAB_OPEN_WITHIN_MS = 1_000;
/** The flood is under way (output is streaming) before `⌘T` is pressed. */
const FLOOD_RUNNING_MS = 300;
const LEAK_SETTLE_MS = 2_000;
/** The warm-up cycle's echo marker (`c-1`), apart from the measured cycles' `c0`…`c49`. */
const WARM_UP_CYCLE = -1;
const STABLE_GAP_MS = 1_500;
const STABLE_HEAP_BYTES = 262_144;
const STABLE_MAX_READS = 8;
const LAYOUT_SAVE_MS = 2_000;
const NO_CHANGE_SETTLE_MS = 1_000;
const SAME_X_SLACK_PX = 2;
const WEB_LINK = "https://example.com/aftermath-terminal-link";
/** Lines of the pasted block: about 1.2 MiB, over the server's 1 MiB input queue. */
const PASTE_LINES = 100_000;
const PASTE_LINE = (i: number): string => `paste-line-${String(i).padStart(6, "0")}`;
const LONG_TEST_MS = 240_000;
const MEDIUM_TEST_MS = 90_000;

let apps: Launched[] = [];
let tempDirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps.toReversed()) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

// ---- helpers ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function repo(): string {
  const r = makeGitRepo();
  tempDirs.push(dirname(r));
  return r;
}

type Setup = { launched: Launched; page: Page; repo: string; threadId: string; chat: Locator };

/** `launchTerminalApp()`, one repo added, one thread made with `echo a` (thread A). */
async function setup(opts: { env?: Record<string, string>; dataDir?: string } = {}): Promise<Setup> {
  const r = repo();
  const launched = await launchTerminalApp(opts);
  apps.push(launched);
  tempDirs.push((launched as Launched & { zdotdir: string }).zdotdir);
  await addProject(launched, r);
  const page = launched.page;
  await send(page, "echo a");
  const first = page.getByTestId("chat-panel").first();
  await expect(first).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  const threadId = (await first.getAttribute("data-thread-id"))!;
  const chat = panelOf(page, threadId);
  await expect(chat.getByTestId("message-assistant")).toContainText("You said", { timeout: UI_TIMEOUT_MS });
  await expect(chat.getByTestId("composer-stop")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  return { launched, page, repo: r, threadId, chat };
}

/** Opens a terminal from the chat with `⌘J` and waits for its prompt. */
async function openTerminal(page: Page): Promise<{ panel: Locator; terminalId: string; pid: number }> {
  const panel = await openTerminalViaKey(page);
  const terminalId = (await panel.getAttribute("data-terminal-id"))!;
  await waitForPrompt(panel);
  const info = (await terminals(page)).find((t) => t.terminalId === terminalId);
  expect(info).toBeDefined();
  return { panel, terminalId, pid: info!.pid };
}

/** Runs `command` whose output ends in `<PREFIX>:<digits>`; returns the number. */
async function runForNumber(panel: Locator, command: string, prefix: string): Promise<number> {
  const re = new RegExp(`^${prefix}:(\\d+)$`);
  const before = (await termLines(panel)).filter((l) => re.test(l)).length;
  await run(panel, command);
  await expect
    .poll(async () => (await termLines(panel)).filter((l) => re.test(l)).length, { timeout: UI_TIMEOUT_MS })
    .toBeGreaterThan(before);
  const hit = (await termLines(panel)).filter((l) => re.test(l)).at(-1)!;
  return Number(re.exec(hit)![1]);
}

/** `stty size` as the shell sees it, and the view's `data-rows`/`data-cols`. */
async function sizes(panel: Locator): Promise<{ stty: string; view: string }> {
  const re = /^SZ:(\d+ \d+)$/;
  const before = (await termLines(panel)).filter((l) => re.test(l)).length;
  await run(panel, "echo SZ:$(stty size)");
  await expect
    .poll(async () => (await termLines(panel)).filter((l) => re.test(l)).length, { timeout: UI_TIMEOUT_MS })
    .toBeGreaterThan(before);
  const stty = re.exec((await termLines(panel)).filter((l) => re.test(l)).at(-1)!)![1]!;
  const view = panel.getByTestId("terminal-view");
  return { stty, view: `${await view.getAttribute("data-rows")} ${await view.getAttribute("data-cols")}` };
}

const boxOf = async (l: Locator) => (await l.boundingBox())!;

/** Drags with real pointer moves (dockview tabs are HTML5-draggable). */
async function dragVia(page: Page, from: Locator, points: { x: number; y: number }[]): Promise<void> {
  const box = await boxOf(from);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (const p of points) await page.mouse.move(p.x, p.y, { steps: 8 });
  await page.mouse.up();
}

/** Renderer counters once two reads `STABLE_GAP_MS` apart agree within `STABLE_HEAP_BYTES`. */
async function stableCounters(page: Page) {
  let prev = await rendererCounters(page);
  for (let i = 0; i < STABLE_MAX_READS; i++) {
    await sleep(STABLE_GAP_MS);
    const next = await rendererCounters(page);
    if (Math.abs(next.heapUsed - prev.heapUsed) <= STABLE_HEAP_BYTES) return next;
    prev = next;
  }
  return prev;
}

const terminalTabCount = (page: Page) => page.locator('[data-testid="dock-tab"][data-kind="terminal"]').count();

/** Every panel kind the saved layout names (`thread`, `draft`, `terminal`). */
function savedKinds(dataDir: string): string[] {
  const body = layoutRow(dataDir)?.body;
  return [...JSON.stringify(body ?? {}).matchAll(/"kind":"([a-z]+)"/g)].map((m) => m[1]!);
}

// ---- terminal tests ----

test("terminal-run-from-chat", async () => {
  // ▶ on a shell fence: types the block into the chat's terminal (a new one below the chat, then
  // the same one again) and runs it. Only shell fences get ▶; a console block runs its `$` lines only.
  const r = repo();
  const launched = await launchTerminalApp();
  apps.push(launched);
  tempDirs.push((launched as Launched & { zdotdir: string }).zdotdir);
  await addProject(launched, r);
  const page = launched.page;
  await send(page, "run-cmd");
  const first = page.getByTestId("chat-panel").first();
  await expect(first).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  const chat = panelOf(page, (await first.getAttribute("data-thread-id"))!);
  await expect(chat.getByTestId("message-assistant")).toContainText("Not a shell", { timeout: UI_TIMEOUT_MS });
  await expect(chat.getByTestId("composer-stop")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });

  const blocks = chat.locator('[data-streamdown="code-block"]');
  await expect(blocks).toHaveCount(3);
  const runButtons = chat.getByTestId("code-run-button");
  await expect(runButtons).toHaveCount(2);
  await expect(blocks.nth(2).getByTestId("code-run-button")).toHaveCount(0);
  await expect(page.getByTestId("terminal-panel")).toHaveCount(0);
  await screenshot(page, "terminal-run-from-chat", "buttons");

  await blocks.nth(0).getByTestId("code-run-button").click();
  const panel = page.getByTestId("terminal-panel");
  await expect(panel).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(panel).toHaveAttribute("data-terminal-id", /.+/, { timeout: UI_TIMEOUT_MS });
  expect(await panel.getAttribute("data-project-id")).toBe(await chat.getAttribute("data-project-id"));
  await waitForLine(panel, realPath(r));
  await waitForLine(panel, "RUN-42");
  await expect(blocks.nth(0).getByTestId("code-run-button")).toHaveAttribute("data-state", "sent");
  const chatBox = await boxOf(chat);
  const termBox = await boxOf(panel);
  expect(termBox.y).toBeGreaterThan(chatBox.y);
  await screenshot(page, "terminal-run-from-chat", "ran-bash");

  // The console block, into the same terminal: its `$` line runs, its output lines are never typed.
  await blocks.nth(1).getByTestId("code-run-button").click();
  await waitForLine(panel, "CON-2");
  await expect(page.getByTestId("terminal-panel")).toHaveCount(1);
  await sleep(NO_CHANGE_SETTLE_MS);
  const text = await termText(panel);
  expect(text).not.toContain("oops-this-is-output");
  expect(text).not.toContain("command not found");
  await screenshot(page, "terminal-run-from-chat", "ran-console");
  evidence("terminal-run-from-chat", {
    runButtons: 2,
    pythonButton: 0,
    terminalsOpened: 1,
    cwdMatches: true,
    outputLinesTyped: 0,
  });
});

test("terminal-echo", async () => {
  const { page, repo: r, chat } = await setup();
  const csp = await cspViolations(page);
  const chatBox = await boxOf(chat);
  const { panel, pid } = await openTerminal(page);
  const termBox = await boxOf(panel);
  expect(termBox.y).toBeGreaterThan(chatBox.y);
  expect(Math.abs(termBox.x - chatBox.x)).toBeLessThanOrEqual(SAME_X_SLACK_PX + 8);
  expect(await panel.getAttribute("data-project-id")).toBe(await chat.getAttribute("data-project-id"));
  await screenshot(page, "terminal-echo", "opened");

  await run(panel, "pwd");
  await waitForLine(panel, realPath(r));
  await run(panel, "echo hi");
  await waitForLine(panel, "hi");
  const envLine = "unset|unset|unset|xterm-256color";
  await run(panel, 'echo "${AFTERMATH_TOKEN-unset}|${AFTERMATH_DATA_DIR-unset}|${AFTERMATH_TEST_SCRIPTED_AGENT-unset}|$TERM"');
  await waitForLine(panel, envLine);
  // Nothing private reaches the shell: no AFTERMATH_* and no ELECTRON_* at all.
  const privateVars = await runForNumber(panel, "echo PRIVATE:$(env | grep -cE '^(AFTERMATH|ELECTRON)_')", "PRIVATE");
  expect(privateVars).toBe(0);
  await screenshot(page, "terminal-echo", "echoed");

  const seen = await csp.read();
  expect(seen.violations).toBe(0);
  expect(seen.consoleCsp).toBe(0);
  expect(seen.workers).toBe(0);
  evidence("terminal-echo", {
    pid,
    below: termBox.y > chatBox.y,
    cwdMatches: true,
    envLine,
    privateEnvVars: privateVars,
    cspViolations: seen.violations + seen.consoleCsp,
    workersConstructed: seen.workers,
  });
});

/*
 * 2026-12-12 (Harness: dependencies): a card worktree whose dependencies the harness installed
 * (`--ignore-scripts`, no postinstall) had node-pty's spawn-helper at 0644, and every terminal was
 * refused ("The terminal helper is not executable"). The harness now sets the bit itself. Here:
 * the helper the server resolves from this checkout's install is executable, and a terminal opens.
 */
test("terminal-spawn-helper-executable", async () => {
  const serverRequire = createRequire(fileURLToPath(new URL("../packages/server/package.json", import.meta.url)));
  const ptyRoot = dirname(dirname(serverRequire.resolve("node-pty")));
  const helper = join(ptyRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
  const helperExists = existsSync(helper);
  // node-pty ships the helper for macOS (the app's platform); elsewhere it may not exist.
  if (process.platform === "darwin") expect(helperExists).toBe(true);
  let mode: number | null = null;
  if (helperExists) {
    mode = statSync(helper).mode & 0o777;
    expect(() => accessSync(helper, fsConstants.X_OK)).not.toThrow();
    expect(mode & 0o111).not.toBe(0);
  }

  const { page } = await setup();
  const { panel, pid } = await openTerminal(page);
  await expect(page.getByText("The terminal helper is not executable")).toHaveCount(0);
  await run(panel, "echo helper-ok-$((6*7))");
  await waitForLine(panel, "helper-ok-42");
  await screenshot(page, "terminal-spawn-helper-executable", "opened");
  evidence("terminal-spawn-helper-executable", {
    helperExists,
    helperMode: mode === null ? null : `0o${mode.toString(8)}`,
    pid,
    refused: false,
  });
});

test("terminal-resize", async () => {
  const { launched, page } = await setup();
  const { panel } = await openTerminal(page);
  const first = await sizes(panel);
  expect(first.stty).toBe(first.view);
  await screenshot(page, "terminal-resize", "initial");

  // ⌘\ from the terminal splits its group: the terminal gets narrower.
  const colsBefore = Number(await panel.getByTestId("terminal-view").getAttribute("data-cols"));
  await panel.locator(".xterm-screen").click();
  await press(page, "Meta+Backslash");
  await expect
    .poll(async () => Number(await panel.getByTestId("terminal-view").getAttribute("data-cols")), { timeout: UI_TIMEOUT_MS })
    .toBeLessThan(colsBefore);
  // The split put a draft beside it and focused that: show the terminal's own tab again.
  const id = (await panel.getAttribute("data-terminal-id"))!;
  await terminalTab(page, id).click();
  const split = await sizes(panel);
  expect(split.stty).toBe(split.view);
  await screenshot(page, "terminal-resize", "split");

  const colsSplit = Number(split.view.split(" ")[1]);
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 800));
  await expect
    .poll(async () => Number(await panel.getByTestId("terminal-view").getAttribute("data-cols")), { timeout: UI_TIMEOUT_MS })
    .not.toBe(colsSplit);
  const resized = await sizes(panel);
  expect(resized.stty).toBe(resized.view);
  await screenshot(page, "terminal-resize", "window-1100x800");
  evidence("terminal-resize", { initial: first, split, window1100x800: resized });
});

test("terminal-close-kills-pty", async () => {
  const { page } = await setup();
  const { panel, terminalId, pid: shellPid } = await openTerminal(page);
  const jobPid = await runForNumber(panel, "sleep 4242 & echo JOB:$!", "JOB");
  expect(pidAlive(jobPid)).toBe(true);
  await waitForPrompt(panel);
  await screenshot(page, "terminal-close-kills-pty", "job-running");
  await terminalTab(page, terminalId).hover();
  await terminalTab(page, terminalId).getByTestId("dock-tab-close").click();
  const deadAfterMs = await waitPidsDead([shellPid, jobPid], CLOSE_KILLS_WITHIN_MS);
  await expect.poll(() => terminals(page), { timeout: UI_TIMEOUT_MS }).toEqual([]);
  await screenshot(page, "terminal-close-kills-pty", "closed");
  evidence("terminal-close-kills-pty", { shellPid, jobPid, deadAfterMs });
});

test("terminal-ctrl-w-and-j-in-terminal", async () => {
  const { page } = await setup();
  const { panel } = await openTerminal(page);
  const groupsBefore = await groupCount(page);
  const tabsBefore = await terminalTabCount(page);
  await panel.locator(".xterm-screen").click();
  const second = await openTerminalViaKey(page);
  const secondId = (await second.getAttribute("data-terminal-id"))!;
  const tabsAfterJ = await terminalTabCount(page);
  expect(tabsAfterJ).toBe(tabsBefore + 1);
  expect(await groupCount(page)).toBe(groupsBefore);
  await waitForPrompt(second);
  const secondPid = (await terminals(page)).find((t) => t.terminalId === secondId)!.pid;
  await screenshot(page, "terminal-ctrl-w-and-j-in-terminal", "two-tabs");

  await second.locator(".xterm-screen").click();
  await press(page, "Meta+KeyW");
  await expect(terminalTab(page, secondId)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  const deadAfterMs = await waitPidsDead([secondPid], CLOSE_KILLS_WITHIN_MS);
  const tabsAfterW = await terminalTabCount(page);
  expect(tabsAfterW).toBe(tabsBefore);
  await screenshot(page, "terminal-ctrl-w-and-j-in-terminal", "closed-one");

  // A fresh launch with no project: ⌘J does nothing.
  const fresh = await launchTerminalApp();
  apps.push(fresh);
  tempDirs.push(fresh.zdotdir);
  await expect(fresh.page.getByTestId("add-project")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const freshTabs = await fresh.page.getByTestId("dock-tab").count();
  await press(fresh.page, "Meta+KeyJ");
  await sleep(NO_CHANGE_SETTLE_MS);
  const freshTabsAfter = await fresh.page.getByTestId("dock-tab").count();
  expect(freshTabsAfter).toBe(freshTabs);
  expect(await terminals(fresh.page)).toEqual([]);
  await screenshot(fresh.page, "terminal-ctrl-w-and-j-in-terminal", "no-project");
  evidence("terminal-ctrl-w-and-j-in-terminal", {
    terminalTabsBefore: tabsBefore,
    terminalTabsAfterCmdJ: tabsAfterJ,
    terminalTabsAfterCmdW: tabsAfterW,
    groups: groupsBefore,
    closedPidDeadAfterMs: deadAfterMs,
    noProjectTabsBefore: freshTabs,
    noProjectTabsAfterCmdJ: freshTabsAfter,
  });
});

test("terminal-quit-no-orphans", async () => {
  const { launched, page } = await setup();
  const one = await openTerminal(page);
  const job1 = await runForNumber(one.panel, "sleep 4343 & echo JOB:$!", "JOB");
  await waitForPrompt(one.panel);
  await one.panel.locator(".xterm-screen").click();
  const twoPanel = await openTerminalViaKey(page);
  await waitForPrompt(twoPanel);
  const twoId = (await twoPanel.getAttribute("data-terminal-id"))!;
  const job2 = await runForNumber(twoPanel, "sleep 4343 & echo JOB:$!", "JOB");
  await waitForPrompt(twoPanel);
  const shells = (await terminals(page)).map((t) => t.pid);
  expect(shells).toHaveLength(2);
  expect((await terminals(page)).some((t) => t.terminalId === twoId)).toBe(true);
  const pids = [...shells, job1, job2];
  for (const p of pids) expect(pidAlive(p)).toBe(true);
  await screenshot(page, "terminal-quit-no-orphans", "two-terminals");
  await launched.app.close();
  const deadAfterMs = await waitPidsDead(pids, QUIT_KILLS_WITHIN_MS);
  evidence("terminal-quit-no-orphans", { pids, deadAfterMs });
});

test("terminal-survives-reload-and-move", async () => {
  const { page, chat } = await setup();
  const { panel, terminalId, pid } = await openTerminal(page);
  await run(panel, "echo before-move");
  await waitForLine(panel, "before-move");
  await waitForPrompt(panel);
  const steps: Record<string, unknown> = { opened: { terminalId, pid } };

  // Drag the terminal's tab onto A's group (its centre).
  const chatBox = await boxOf(chat);
  await dragVia(page, terminalTab(page, terminalId), [
    { x: chatBox.x + chatBox.width / 2, y: chatBox.y + chatBox.height / 2 - 40 },
    { x: chatBox.x + chatBox.width / 2, y: chatBox.y + chatBox.height / 2 },
  ]);
  const moved = terminalPanel(page, terminalId);
  await expect(moved).toHaveAttribute("data-state", "live", { timeout: UI_TIMEOUT_MS });
  // A's tab and the terminal's tab now share one group.
  await expect
    .poll(async () => {
      const t = await boxOf(terminalTab(page, terminalId));
      const a = await boxOf(page.locator('[data-testid="dock-tab"][data-thread-id]').first());
      return Math.abs(t.y - a.y);
    }, { timeout: UI_TIMEOUT_MS })
    .toBeLessThan(2);
  await waitForLine(moved, "before-move");
  expect((await terminals(page)).find((t) => t.terminalId === terminalId)?.pid).toBe(pid);
  const beforeMoveAfterMove = await lineCount(moved, "before-move");
  expect(beforeMoveAfterMove).toBe(1);
  await run(moved, "echo after-move");
  await waitForLine(moved, "after-move");
  await waitForPrompt(moved);
  steps.moved = { terminalId, pid, beforeMoveLines: beforeMoveAfterMove };
  await screenshot(page, "terminal-survives-reload-and-move", "moved");

  await page.reload();
  const restored = terminalPanel(page, terminalId);
  await expect(restored).toHaveAttribute("data-state", "live", { timeout: RECONNECT_TIMEOUT_MS });
  await waitForLine(restored, "after-move");
  expect((await terminals(page)).find((t) => t.terminalId === terminalId)?.pid).toBe(pid);
  const counts = { beforeMove: await lineCount(restored, "before-move"), afterMove: await lineCount(restored, "after-move") };
  expect(counts).toEqual({ beforeMove: 1, afterMove: 1 });
  await run(restored, "echo after-reload");
  await waitForLine(restored, "after-reload");
  steps.reloaded = { terminalId, pid, lineCounts: counts };
  await screenshot(page, "terminal-survives-reload-and-move", "reloaded");
  evidence("terminal-survives-reload-and-move", steps);
});

test("terminal-flood-and-replay", { tag: PERF_TAG }, async () => {
  test.setTimeout(MEDIUM_TEST_MS);
  const { page } = await setup();
  await installPerfProbes(page);
  const { panel, terminalId } = await openTerminal(page);
  const before = await serverStats(page, true);
  await resetPerf(page);
  const t0 = Date.now();
  await run(panel, `seq 1 ${FLOOD_LINES}; echo FLOOD-DONE`);
  await sleep(FLOOD_RUNNING_MS);
  // The UI is not starved: ⌘T opens a tab within a second while the flood runs.
  const tTab = Date.now();
  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const tabOpenMs = Date.now() - tTab;
  await screenshot(page, "terminal-flood-and-replay", "tab-during-flood");
  await terminalTab(page, terminalId).click();
  await waitForLine(panel, "FLOOD-DONE", FLOOD_DONE_WITHIN_MS);
  const floodMs = Date.now() - t0;
  const perf = await readPerf(page);
  const after = await serverStats(page);
  await screenshot(page, "terminal-flood-and-replay", "flood-done");

  await page.reload();
  const restored = terminalPanel(page, terminalId);
  await expect(restored).toHaveAttribute("data-state", "live", { timeout: RECONNECT_TIMEOUT_MS });
  await waitForLine(restored, "FLOOD-DONE");
  const replayBytes = Number(await restored.getByTestId("terminal-view").getAttribute("data-replay-bytes"));
  const lines = (await termLines(restored)).filter((l) => l !== "");
  const doneAt = lines.lastIndexOf("FLOOD-DONE");
  // Only the prompt may follow FLOOD-DONE.
  expect(lines.slice(doneAt + 1).every((l) => /[%#$]$/.test(l))).toBe(true);
  const numbers = lines.slice(0, doneAt).filter((l) => /^\d+$/.test(l)).map(Number);
  expect(numbers.length).toBeGreaterThan(0);
  expect(numbers.at(-1)).toBe(FLOOD_LINES);
  let repeats = 0;
  let gaps = 0;
  for (let i = 1; i < numbers.length; i++) {
    if (numbers[i] === numbers[i - 1]) repeats += 1;
    else if (numbers[i] !== numbers[i - 1]! + 1) gaps += 1;
  }
  expect(repeats).toBe(0);
  expect(gaps).toBe(0);
  await screenshot(page, "terminal-flood-and-replay", "replayed");

  const values = {
    serverLoopDelayMaxMs: after.loopDelayMaxMs,
    rendererLongTaskMaxMs: perf.longTaskMaxMs,
    rafIntervalP95Ms: perf.frameP95Ms,
    serverHeapGrowthBytes: after.heapUsedBytes - before.heapUsedBytes,
    replayBytes,
    floodMs,
    tabOpenMs,
    frames: perf.frames,
    longTasks: perf.longTasks,
    serverHeapBeforeBytes: before.heapUsedBytes,
    serverHeapAfterBytes: after.heapUsedBytes,
  };
  evidence("terminal-flood-and-replay", { ...values, visibleSeqLines: numbers.length, repeats, gaps });
  expect(tabOpenMs).toBeLessThanOrEqual(TAB_OPEN_WITHIN_MS);
  expect(floodMs).toBeLessThanOrEqual(FLOOD_DONE_WITHIN_MS);
  recordPerf("terminal-flood-and-replay", values, {
    serverLoopDelayMaxMs: SERVER_LOOP_MAX_MS,
    rendererLongTaskMaxMs: RENDERER_LONG_TASK_MAX_MS,
    rafIntervalP95Ms: RENDERER_FRAME_P95_MS,
    serverHeapGrowthBytes: SERVER_HEAP_SLACK_BYTES,
    replayBytes: TERMINAL_SCROLLBACK_BYTES,
  });
});

test("terminal-open-close-50", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page } = await setup();
  const cycle = async (i: number): Promise<number> => {
    const { panel, terminalId, pid } = await openTerminal(page);
    await run(panel, `echo c${i}`);
    await waitForLine(panel, `c${i}`);
    await waitForPrompt(panel);
    await panel.locator(".xterm-screen").click();
    await press(page, "Meta+KeyW");
    await expect(terminalTab(page, terminalId)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
    await expect(page.getByTestId("terminal-panel")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
    return pid;
  };
  // Warm-up: one full cycle (open, type, close), so lazy code and first-use caches are in.
  const warmPid = await cycle(WARM_UP_CYCLE);
  await waitPidsDead([warmPid], CLOSE_KILLS_WITHIN_MS);
  await sleep(LEAK_SETTLE_MS);
  // Measured: two heap reads 3 s apart with nothing in between first differ by about 7 MB (a
  // one-off allocation after the first read), then by nothing: the baseline waits for that.
  const baseline = await stableCounters(page);
  const serverBaseline = await serverStats(page);
  const pids: number[] = [];
  for (let i = 0; i < CYCLES; i++) {
    pids.push(await cycle(i));
    if (i === 0) await screenshot(page, "terminal-open-close-50", "first-cycle-done");
  }
  await sleep(LEAK_SETTLE_MS);
  const serverAfter = await serverStats(page);
  const pidsAlive = pids.filter(pidAlive).length;
  const xtermsAfter = await page.evaluate(() => document.querySelectorAll(".xterm").length);
  const final = await rendererCounters(page);
  await screenshot(page, "terminal-open-close-50", "after-cycles");
  const values = {
    terminalsAfter: serverAfter.terminals,
    pidsAlive,
    xtermsAfter,
    jsEventListenersGrowth: final.jsEventListeners - baseline.jsEventListeners,
    nodesGrowth: final.nodes - baseline.nodes,
    heapUsedGrowthBytes: final.heapUsed - baseline.heapUsed,
    serverHeapGrowthBytes: serverAfter.heapUsedBytes - serverBaseline.heapUsedBytes,
    cycles: CYCLES,
  };
  evidence("terminal-open-close-50", {
    cycles: CYCLES,
    baseline: { ...baseline, serverHeapUsedBytes: serverBaseline.heapUsedBytes, terminals: serverBaseline.terminals },
    final: { ...final, serverHeapUsedBytes: serverAfter.heapUsedBytes, terminals: serverAfter.terminals },
    pidsRecorded: pids.length,
    pidsAlive,
  });
  recordPerf("terminal-open-close-50", values, {
    terminalsAfter: 0,
    pidsAlive: 0,
    xtermsAfter: 0,
    jsEventListenersGrowth: LEAK_LISTENERS_SLACK,
    nodesGrowth: LEAK_NODES_SLACK,
    heapUsedGrowthBytes: LEAK_HEAP_SLACK_BYTES,
    serverHeapGrowthBytes: SERVER_HEAP_SLACK_BYTES,
  });
});

test("terminal-server-respawn", async () => {
  test.setTimeout(MEDIUM_TEST_MS);
  const { page, chat } = await setup();
  const { panel, terminalId, pid: oldPid } = await openTerminal(page);
  const jobPid = await runForNumber(panel, "sleep 4646 & echo JOB:$!", "JOB");
  await waitForPrompt(panel);
  const server = await serverPid(page);
  process.kill(server);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  await expect(terminalPanel(page, terminalId).getByTestId("terminal-exited")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await waitPidsDead([oldPid, jobPid], QUIT_KILLS_WITHIN_MS);
  await sleep(NO_CHANGE_SETTLE_MS);
  const after = await terminals(page);
  expect(after).toEqual([]);
  await screenshot(page, "terminal-server-respawn", "exited");

  // ⌘J from A: a new live terminal.
  await chat.getByTestId("composer-input").click();
  await press(page, "Meta+KeyJ");
  await expect
    .poll(async () => (await terminals(page)).length, { timeout: UI_TIMEOUT_MS })
    .toBe(1);
  const fresh = (await terminals(page))[0]!;
  const freshPanel = terminalPanel(page, fresh.terminalId);
  await expect(freshPanel).toHaveAttribute("data-state", "live", { timeout: UI_TIMEOUT_MS });
  await waitForPrompt(freshPanel);
  await run(freshPanel, "echo respawned");
  await waitForLine(freshPanel, "respawned");
  await screenshot(page, "terminal-server-respawn", "new-terminal");
  evidence("terminal-server-respawn", {
    oldShellPid: oldPid,
    oldJobPid: jobPid,
    oldPidsDead: !pidAlive(oldPid) && !pidAlive(jobPid),
    terminalsAfterRespawn: after.length,
    autoRestarted: false,
    newShellPid: fresh.pid,
  });
});

test("terminal-server-sigkill-no-orphans", async () => {
  test.setTimeout(MEDIUM_TEST_MS);
  const { page } = await setup();
  const { panel, terminalId, pid: shellPid } = await openTerminal(page);
  const jobPid = await runForNumber(panel, "sleep 4747 & echo JOB:$!", "JOB");
  await waitForPrompt(panel);
  const server = await serverPid(page);
  process.kill(server, "SIGKILL");
  const deadAfterMs = await waitPidsDead([shellPid, jobPid], QUIT_KILLS_WITHIN_MS);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  await expect(terminalPanel(page, terminalId).getByTestId("terminal-exited")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  expect(await terminals(page)).toEqual([]);
  await screenshot(page, "terminal-server-sigkill-no-orphans", "after-sigkill");
  evidence("terminal-server-sigkill-no-orphans", { shellPid, jobPid, signal: "SIGKILL", deadAfterMs });
});

test("terminal-exit-command", async () => {
  const { page } = await setup();
  const { panel, terminalId } = await openTerminal(page);
  await run(panel, "exit");
  await expect(panel.getByTestId("terminal-exited")).toHaveText("Terminal exited (code 0)", { timeout: UI_TIMEOUT_MS });
  await sleep(NO_CHANGE_SETTLE_MS);
  await expect(terminalTab(page, terminalId)).toHaveCount(1);
  await screenshot(page, "terminal-exit-command", "exited");
  await terminalTab(page, terminalId).hover();
  await terminalTab(page, terminalId).getByTestId("dock-tab-close").click();
  await expect(terminalTab(page, terminalId)).toHaveCount(0);
});

test("terminal-exited-reattach-replays", async () => {
  const { page } = await setup();
  const { panel, terminalId } = await openTerminal(page);
  await run(panel, "echo RETAINED-MARK; exit 3");
  await expect(panel.getByTestId("terminal-exited")).toHaveText("Terminal exited (code 3)", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "terminal-exited-reattach-replays", "exited");

  // Within the TTL an exited terminal is still attachable: the replay, then its exit.
  const session = await rawTermSession(page);
  let events;
  try {
    events = await session.attach(terminalId, UI_TIMEOUT_MS);
  } finally {
    session.close();
  }
  const types = events.map((e) => e.type);
  const replay = events.find((e) => e.type === "replay");
  const exit = events.find((e) => e.type === "exit");
  expect(types[0]).toBe("replay");
  expect(types.at(-1)).toBe("exit");
  expect(replay !== undefined && replay.type === "replay" && replay.data.includes("RETAINED-MARK")).toBe(true);
  expect(exit !== undefined && exit.type === "exit" ? exit.exitCode : null).toBe(3);

  // And in the UI: hide the tab and show it again; the output and the exit are still there.
  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(terminalPanel(page, terminalId)).toHaveCount(0);
  await terminalTab(page, terminalId).click();
  const shown = terminalPanel(page, terminalId);
  await waitForLine(shown, "RETAINED-MARK");
  await expect(shown.getByTestId("terminal-exited")).toHaveText("Terminal exited (code 3)", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "terminal-exited-reattach-replays", "shown-again");
  evidence("terminal-exited-reattach-replays", {
    rawEventTypes: types,
    rawReplayHasMarker: true,
    rawExitCode: 3,
    uiShowsMarkerAndExit: true,
  });
});

test("terminal-restart-drops-tab", async () => {
  test.setTimeout(MEDIUM_TEST_MS);
  const { launched, page, threadId } = await setup();
  const { terminalId } = await openTerminal(page);
  await waitForSavedLayout(launched.dataDir, (row) => JSON.stringify(row.body).includes(terminalId), UI_TIMEOUT_MS);
  const kindsBefore = savedKinds(launched.dataDir);
  expect(kindsBefore).toContain("terminal");
  await screenshot(page, "terminal-restart-drops-tab", "before");
  await launched.app.close();

  const second = await launchTerminalApp({ dataDir: launched.dataDir });
  apps.push(second);
  tempDirs.push(second.zdotdir);
  const p2 = second.page;
  await expect(panelOf(p2, threadId)).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(p2.getByTestId("terminal-panel")).toHaveCount(0);
  await expect(p2.locator('[data-testid="dock-tab"][data-kind="terminal"]')).toHaveCount(0);
  expect(await terminals(p2)).toEqual([]);
  await expect
    .poll(() => savedKinds(launched.dataDir).includes("terminal"), { timeout: LAYOUT_SAVE_MS })
    .toBe(false);
  const kindsAfter = savedKinds(launched.dataDir);
  await screenshot(p2, "terminal-restart-drops-tab", "after");
  evidence("terminal-restart-drops-tab", { kindsBefore, kindsAfter, shellsAfterRelaunch: 0 });
});

test("terminal-web-link", async () => {
  const { launched, page } = await setup();
  await launched.app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as unknown as { __opened: string[] }).__opened = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
    }) as never;
  });
  const opened = () => launched.app.evaluate(() => [...(globalThis as unknown as { __opened: string[] }).__opened]);
  const urlBefore = page.url();
  const { panel } = await openTerminal(page);
  await run(panel, `echo ${WEB_LINK}`);
  await waitForLine(panel, WEB_LINK);
  await waitForPrompt(panel);
  // The output row (not the command row): hover its first characters, then click.
  const rowIndex = (await termLines(panel)).indexOf(WEB_LINK);
  const row = panel.locator(".xterm-rows > div").nth(rowIndex);
  const rb = await boxOf(row);
  const target = { x: rb.x + 40, y: rb.y + rb.height / 2 };
  await page.mouse.move(target.x - 10, target.y);
  await page.mouse.move(target.x, target.y, { steps: 4 });
  await sleep(300);
  await page.mouse.click(target.x, target.y);
  await expect.poll(opened, { timeout: UI_TIMEOUT_MS }).toEqual([WEB_LINK]);
  await sleep(NO_CHANGE_SETTLE_MS);
  const calls = await opened();
  expect(calls).toEqual([WEB_LINK]);
  expect(launched.app.windows()).toHaveLength(1);
  expect(page.url()).toBe(urlBefore);
  await screenshot(page, "terminal-web-link", "clicked");
  evidence("terminal-web-link", { calls, appWindows: launched.app.windows().length, pageUrlUnchanged: true });
});

test("terminal-no-io-logged", async () => {
  const { launched, page } = await setup();
  const marker = `IO-MARKER-${randomBytes(6).toString("hex")}`;
  const { panel, terminalId } = await openTerminal(page);
  await typeIn(panel, `echo ${marker}`);
  await page.keyboard.press("Enter");
  await waitForLine(panel, marker);
  await waitForPrompt(panel);
  await screenshot(page, "terminal-no-io-logged", "echoed");
  await terminalTab(page, terminalId).hover();
  await terminalTab(page, terminalId).getByTestId("dock-tab-close").click();
  await expect.poll(() => terminals(page), { timeout: UI_TIMEOUT_MS }).toEqual([]);
  await sleep(NO_CHANGE_SETTLE_MS);
  const logs = launched.output();
  const markerInLogs = logs.includes(marker) || logs.includes("echo IO-MARKER");
  expect(markerInLogs).toBe(false);
  const lifecycle = logs.split("\n").filter((l) => /\[server\] terminal \S+ (opened \(pid \d+\)|exited \(code [^)]+\))$/.test(l.trim()));
  expect(lifecycle.some((l) => l.includes(`terminal ${terminalId} opened`))).toBe(true);
  expect(lifecycle.some((l) => l.includes(`terminal ${terminalId} exited`))).toBe(true);
  // Every terminal log line carries ids and numbers only.
  const terminalLines = logs.split("\n").filter((l) => l.includes("[server] terminal"));
  expect(terminalLines.length).toBe(lifecycle.length);
  evidence("terminal-no-io-logged", { markerInLogs, lifecycleLines: lifecycle.length });
});

test("terminal-shell-fallback", async () => {
  const { page } = await setup({ env: { SHELL: "/nonexistent/sh" } });
  const { panel } = await openTerminal(page);
  // zsh names the option, bash has a flag for it.
  await run(panel, 'echo "SH:$0"; { [[ -o login ]] || shopt -q login_shell; } 2>/dev/null && echo LOGIN:yes');
  await expect.poll(async () => (await termLines(panel)).find((l) => /^SH:\S+$/.test(l)) ?? null, { timeout: UI_TIMEOUT_MS }).not.toBeNull();
  const line = (await termLines(panel)).find((l) => /^SH:\S+$/.test(l))!;
  const shell = (await terminals(page))[0]!.shell;
  const fallback = process.platform === "darwin" ? "zsh" : "bash";
  expect(shell).toBe(fallback);
  // The fallback is `/bin/zsh -l` (bash on Linux): a login shell by its flag, so `$0` is its path, not `-zsh`.
  expect(line).toBe(`SH:/bin/${fallback}`);
  await waitForLine(panel, "LOGIN:yes");
  await screenshot(page, "terminal-shell-fallback", "zsh");
  evidence("terminal-shell-fallback", { line, shell, loginShell: true });
});

// ---- the carry-overs of Tasks 2 and 5 ----

test("terminal-input-exactly-once", async () => {
  const { page } = await setup();
  const { panel, terminalId } = await openTerminal(page);
  // The UI's own writes use small seqs; these start far above them, and nothing is typed in
  // the UI afterwards (its next seq would be below these and ignored, as the protocol says).
  const base = 1_000_000;
  const drops: { variant: string; seq: number; marker: string }[] = [];

  // 1. The socket drops right after the write is sent: its reply is never read.
  const s1 = await rawTermSession(page);
  s1.send("WriteTerminal", { terminalId, data: "echo ONCE-A\r", seq: base + 1 });
  s1.close();
  drops.push({ variant: "closed-right-after-send", seq: base + 1, marker: "ONCE-A" });
  // 2. The write is applied, then the socket drops before the client sees the reply.
  const s2 = await rawTermSession(page);
  s2.send("WriteTerminal", { terminalId, data: "echo ONCE-B\r", seq: base + 2 });
  await sleep(200);
  s2.close();
  drops.push({ variant: "closed-after-apply", seq: base + 2, marker: "ONCE-B" });

  // The client re-attaches, reads lastAppliedSeq, and resends what is above it, in order.
  const s3 = await rawTermSession(page);
  let lastAppliedSeq = -1;
  const resent: number[] = [];
  try {
    const events = await s3.attach(terminalId, 500);
    const replay = events.find((e) => e.type === "replay");
    lastAppliedSeq = replay !== undefined && replay.type === "replay" ? replay.lastAppliedSeq : -1;
    expect(lastAppliedSeq).toBeGreaterThanOrEqual(base + 1);
  } finally {
    s3.close();
  }
  const s4 = await rawTermSession(page);
  try {
    // A client that did not trust lastAppliedSeq and resent both: still applied once.
    for (const d of drops) {
      const exit = await s4.call("WriteTerminal", { terminalId, data: `echo ${d.marker}\r`, seq: d.seq });
      expect(exit.ok, `resend of seq +${d.seq - base}: ${exit.tag}`).toBe(true);
      resent.push(d.seq);
    }
    const exit = await s4.call("WriteTerminal", { terminalId, data: "echo ONCE-END\r", seq: base + 3 });
    expect(exit.ok).toBe(true);
  } finally {
    s4.close();
  }
  // The server's own record of the shell's output (the replay ring), read on a fresh socket.
  // (A raw attach takes over the terminal's attachment, so the UI's view stops at this point.)
  const s5 = await rawTermSession(page);
  let ring = "";
  try {
    await expect
      .poll(
        async () => {
          const ev = await s5.attach(terminalId, 500);
          const r = ev.find((e) => e.type === "replay");
          ring = r !== undefined && r.type === "replay" ? r.data : "";
          // bash writes a mode change and a return between the command's line and its output.
          return /[\r\n]ONCE-END/.test(ring);
        },
        { timeout: UI_TIMEOUT_MS },
      )
      .toBe(true);
  } finally {
    s5.close();
  }
  // eslint-disable-next-line no-control-regex
  const ringLines = ring.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/\r?\n/).map((l) => l.replace(/\r/g, "").trimEnd());
  const counts = {
    a: ringLines.filter((l) => l === "ONCE-A").length,
    b: ringLines.filter((l) => l === "ONCE-B").length,
    end: ringLines.filter((l) => l === "ONCE-END").length,
  };
  await screenshot(page, "terminal-input-exactly-once", "applied-once");
  evidence("terminal-input-exactly-once", { drops, lastAppliedSeqAfterDrops: lastAppliedSeq - base, resent: resent.map((s) => s - base), outputLines: counts });
  expect(counts).toEqual({ a: 1, b: 1, end: 1 });
});

test("terminal-paste-order-and-busy", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, repo: r } = await setup();
  const { panel } = await openTerminal(page);
  const out = join(r, "pasted.txt");
  // No echo: the shell takes the bytes as typed; cat writes them to a file the test reads.
  await run(panel, "stty -echo; cat > pasted.txt; stty echo; echo PASTE-DONE");
  // bash turns its bracketed paste off as the command starts; the view has to have read that.
  await sleep(1_500);
  await page.keyboard.type("typed-before\n");
  const block = Array.from({ length: PASTE_LINES }, (_, i) => PASTE_LINE(i)).join("\n") + "\n";
  const pasteBytes = Buffer.byteLength(block);
  expect(pasteBytes).toBeGreaterThan(TERMINAL_INPUT_QUEUE_MAX_BYTES);
  await panel.locator(".xterm-helper-textarea").evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, block);
  await page.keyboard.type("typed-after\n");
  await page.keyboard.press("Control+D");
  await waitForLine(panel, "PASTE-DONE", LONG_TEST_MS / 2);
  const lines = readFileSync(out, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const expected = ["typed-before", ...Array.from({ length: PASTE_LINES }, (_, i) => PASTE_LINE(i)), "typed-after"];
  const firstMismatch = lines.findIndex((l, i) => l !== expected[i]);
  await screenshot(page, "terminal-paste-order-and-busy", "done");
  evidence("terminal-paste-order-and-busy", {
    pasteBytes,
    overInputQueueBy: pasteBytes - TERMINAL_INPUT_QUEUE_MAX_BYTES,
    linesExpected: expected.length,
    linesReceived: lines.length,
    firstMismatch,
    inputLostShown: (await page.getByTestId("dock-tab-input-lost").count()) > 0,
  });
  expect(lines.length).toBe(expected.length);
  expect(firstMismatch).toBe(-1);
  await expect(page.getByTestId("dock-tab-input-lost")).toHaveCount(0);
});

test("terminal-hidden-window-flood-no-stall", async () => {
  test.setTimeout(MEDIUM_TEST_MS);
  const { page, repo: r } = await setup();
  const { panel } = await openTerminal(page);
  const marker = join(r, "flood-finished");
  // A minimized window: the page is hidden and gets no animation frames. A hidden E2E window
  // keeps painting (backgroundThrottling off), so both are emulated in the page.
  await page.evaluate(() => {
    // Frames are held, not dropped: a minimized window runs them when it is shown again.
    const w = window as unknown as { __raf?: typeof requestAnimationFrame; __heldFrames?: FrameRequestCallback[] };
    w.__raf = window.requestAnimationFrame;
    w.__heldFrames = [];
    window.requestAnimationFrame = (cb) => {
      w.__heldFrames!.push(cb);
      return 0;
    };
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await run(panel, `seq 1 ${FLOOD_LINES}; touch flood-finished`);
  const visibility = await page.evaluate(() => document.visibilityState);
  const t0 = Date.now();
  await expect.poll(() => existsSync(marker), { timeout: FLOOD_DONE_WITHIN_MS }).toBe(true);
  const finishedMs = Date.now() - t0;
  await page.evaluate(() => {
    const w = window as unknown as { __raf: typeof requestAnimationFrame; __heldFrames: FrameRequestCallback[] };
    window.requestAnimationFrame = w.__raf;
    for (const cb of w.__heldFrames.splice(0)) window.requestAnimationFrame(cb);
    delete (document as unknown as Record<string, unknown>).visibilityState;
    delete (document as unknown as Record<string, unknown>).hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitForLine(panel, String(FLOOD_LINES));
  await waitForPrompt(panel, UI_TIMEOUT_MS);
  await screenshot(page, "terminal-hidden-window-flood-no-stall", "finished");
  evidence("terminal-hidden-window-flood-no-stall", { lines: FLOOD_LINES, visibilityDuringFlood: visibility, finishedMs });
});

