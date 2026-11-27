import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import {
  addProject,
  launchChat,
  makeGitRepo,
  realPath,
  repoName,
  send,
  serverPid,
  stubFolderDialog,
} from "./helpers/project";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("phase-2");

const UI_TIMEOUT_MS = 10_000;
const INTERRUPT_TIMEOUT_MS = 3_000;
const RESTART_TEST_TIMEOUT_MS = 90_000;
const RECONNECT_TIMEOUT_MS = 20_000;
const NO_SECOND_TURN_WAIT_MS = 1_000;
const NO_RESTART_WAIT_MS = 3_000;
const SCRIPTED_LOG = "[server] agent claude: scripted";
const SDK_LOG = "[server] agent claude: sdk";
const RECOVERED_LOG = "[server] recovered 1 interrupted turn(s)";
const SESSION_PREFIX = "scripted-";
const INTERRUPTED_BY_USER = "Interrupted";
const INTERRUPTED_BY_RESTART = "Interrupted — the app was closed";
const WORKING = "Working on it…";

/** Every app this test launched; the afterEach closes them all. */
let apps: Launched[] = [];
/** Temp dirs (repo parents, shared data roots) the afterEach removes. */
let tempDirs: string[] = [];
let tempRoots: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  // A failing test never reached its last step: capture the failure state.
  if (last && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
  // Record before cleanup, so a cleanup that throws can never lose the record.
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    for (const root of tempRoots) removeTempRoot(root);
  } finally {
    apps = [];
    tempDirs = [];
    tempRoots = [];
  }
});
test.afterAll(() => writeReport());

async function chat(opts: { dataDir?: string } = {}): Promise<Launched> {
  const launched = await launchChat(opts);
  apps.push(launched);
  return launched;
}

function repo(): string {
  const path = makeGitRepo();
  tempDirs.push(dirname(path));
  return path;
}

/** A data dir that outlives one launch, for the restart tests. */
function sharedDataDir(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

/** A launched chat app with one project added and its draft open. */
async function chatWithProject(): Promise<{ launched: Launched; page: Page; repo: string }> {
  const launched = await chat();
  const path = repo();
  await addProject(launched, path);
  return { launched, page: launched.page, repo: path };
}

const hexToRgb = (hex: string): string => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

const lastTurn = (page: Page) => page.locator("[data-turn-state]").last();
const assistant = (page: Page) => page.getByTestId("message-assistant").last();

async function completed(page: Page): Promise<void> {
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
}

async function askMode(page: Page): Promise<void> {
  await page.getByTestId("permission-toggle").click();
  await expect(page.getByTestId("permission-toggle")).toHaveText("Ask");
}

const threadId = async (page: Page): Promise<string> => {
  const id = await page.getByTestId("thread-row").first().getAttribute("data-thread-id");
  expect(id).toBeTruthy();
  return id!;
};

/** Collapsed tool rows and reasoning unmount their content: open the trigger first. */
const expand = (container: ReturnType<Page["getByTestId"]>) =>
  container.locator("button").first().click();

test("scripted-agent-switch", async () => {
  const scripted = await chat();
  await expect.poll(() => scripted.output(), { timeout: UI_TIMEOUT_MS }).toContain(SCRIPTED_LOG);
  await screenshot(scripted.page, "scripted-agent-switch", "scripted");
  const plain = await launchApp();
  apps.push(plain);
  await expect.poll(() => plain.output(), { timeout: UI_TIMEOUT_MS }).toContain(SDK_LOG);
  expect(plain.output()).not.toContain(SCRIPTED_LOG);
  await screenshot(plain.page, "scripted-agent-switch", "sdk");
  const line = (out: string, needle: string) =>
    out.split("\n").find((l) => l.includes(needle))?.trim() ?? null;
  evidence("scripted-agent-switch", {
    withScriptedEnv: line(scripted.output(), SCRIPTED_LOG),
    withoutScriptedEnv: line(plain.output(), SDK_LOG),
  });
});

test("add-project", async () => {
  const launched = await chat();
  const path = repo();
  await addProject(launched, path);
  const { page } = launched;
  await expect(page.getByTestId("project-row")).toHaveText(repoName(path));
  await expect(page.getByTestId("draft-thread")).toBeVisible();
  expect(existsSync(join(launched.dataDir, "aftermath.db"))).toBe(true);
  await screenshot(page, "add-project", "added");
});

test("add-project-cancel", async () => {
  const { app, page } = await chat();
  await stubFolderDialog(app, null);
  await page.getByTestId("add-project").click();
  await expect(page.getByTestId("projects-empty")).toBeVisible();
  await expect(page.getByTestId("sidebar-error")).toHaveCount(0);
  await expect(page.getByTestId("project-row")).toHaveCount(0);
  await screenshot(page, "add-project-cancel", "cancelled");
});

test("add-project-rejects-non-git", async () => {
  const { app, page } = await chat();
  const plain = dirname(repo());
  await stubFolderDialog(app, plain);
  await page.getByTestId("add-project").click();
  await expect(page.getByTestId("sidebar-error")).toContainText("Not a git repository");
  await expect(page.getByTestId("project-row")).toHaveCount(0);
  await screenshot(page, "add-project-rejects-non-git", "rejected");
});

test("add-project-duplicate", async () => {
  const launched = await chat();
  const path = repo();
  await addProject(launched, path);
  await screenshot(launched.page, "add-project-duplicate", "first");
  await addProject(launched, path);
  await expect(launched.page.getByTestId("project-row")).toHaveCount(1);
  await expect(launched.page.getByTestId("sidebar-error")).toHaveCount(0);
  await screenshot(launched.page, "add-project-duplicate", "second");
});

test("markdown-streams", async () => {
  const { page } = await chatWithProject();
  const consoleCsp: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) consoleCsp.push(m.text());
  });
  await page.evaluate(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`),
    );
  });
  await send(page, "markdown");
  // Both in one snapshot: the turn is still running while "Plan" is already on screen.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const running = document.querySelector('[data-testid="turn-running"]') !== null;
          const msgs = document.querySelectorAll('[data-testid="message-assistant"]');
          const text = msgs[msgs.length - 1]?.textContent ?? "";
          return running && text.includes("Plan");
        }),
      { timeout: UI_TIMEOUT_MS, intervals: [20] },
    )
    .toBe(true);
  await screenshot(page, "markdown-streams", "streaming");
  await completed(page);
  const msg = assistant(page);
  const table = msg.locator("table");
  await expect(table).toBeVisible();
  await expect(table.locator("td", { hasText: /^1$/ })).toHaveCount(1);
  await expect(table.locator("td", { hasText: /^2$/ })).toHaveCount(1);
  const boxes = msg.locator("input[type=checkbox]");
  await expect(boxes).toHaveCount(2);
  expect([await boxes.nth(0).isChecked(), await boxes.nth(1).isChecked()].filter(Boolean)).toHaveLength(1);
  const pre = msg.locator("pre");
  await expect(pre).toContainText("const answer: number = 42;");
  // Shiki tokens carry their colours as CSS variables (`--shiki-dark`), not `color:`;
  // highlighted means several distinct computed token colours, with the dark theme applied.
  const tokens = pre.locator('span[style*="--shiki-dark"]');
  await expect(tokens.first()).toBeAttached();
  const colours = await tokens.evaluateAll((spans) =>
    spans.map((s) => ({
      text: s.textContent ?? "",
      computed: getComputedStyle(s).color,
      dark: (s as HTMLElement).style.getPropertyValue("--shiki-dark").trim(),
    })),
  );
  expect(new Set(colours.map((c) => c.computed)).size).toBeGreaterThanOrEqual(2);
  const keyword = colours.find((c) => c.text === "const");
  expect(keyword).toBeDefined();
  // Dark-only app: the dark Shiki palette must apply whatever the OS/emulated colour scheme is.
  // Soft, so the rest of the test still runs (and reports) when this one fails.
  expect.soft(keyword!.computed, "code tokens use the dark Shiki palette").toBe(hexToRgb(keyword!.dark));
  await expect(page.getByTestId("thread-row")).toHaveText("markdown");
  await expect(page.getByTestId("model-picker")).toBeDisabled();
  const violations = await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
  expect(violations).toEqual([]);
  expect(consoleCsp).toEqual([]);
  await screenshot(page, "markdown-streams", "completed");
});

test("tool-and-reasoning", async () => {
  const { page } = await chatWithProject();
  await send(page, "tools");
  await expect(page.getByText("All tests pass.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  const reasoning = page.getByTestId("reasoning");
  if (!(await reasoning.getByText("Checking the test setup.").isVisible())) await expand(reasoning);
  await expect(reasoning).toContainText("Checking the test setup.");
  await screenshot(page, "tool-and-reasoning", "reasoning");
  const row = page.getByTestId("tool-row");
  await expect(row).toContainText("Ran `pnpm test`");
  await expect(row).toHaveAttribute("data-state", "done");
  await expand(row);
  await expect(row).toContainText("3 passed");
  await screenshot(page, "tool-and-reasoning", "tool-expanded");
});

test("auto-mode-no-prompt", async () => {
  const { page } = await chatWithProject();
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, "edit-inside");
  await expect(page.getByText("Done.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  const row = page.getByTestId("tool-row");
  await expect(row).toContainText("Edited src/app.ts");
  await expect(row).toHaveAttribute("data-state", "done");
  await screenshot(page, "auto-mode-no-prompt", "done");
});

test("ask-mode-approve", async () => {
  const { page } = await chatWithProject();
  await askMode(page);
  await send(page, "edit-inside");
  await expect(page.getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.locator('[data-testid="thread-row"][data-status="awaiting-approval"]')).toHaveCount(1);
  await screenshot(page, "ask-mode-approve", "card");
  await page.getByTestId("approval-approve").click();
  await expect(page.getByTestId("approval-decision")).toHaveText("Approved");
  await expect(page.getByText("Done.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("tool-row")).toHaveAttribute("data-state", "done");
  await expect(page.getByTestId("thread-row")).toHaveAttribute("data-status", "idle");
  await screenshot(page, "ask-mode-approve", "approved");
});

test("ask-mode-approve-always", async () => {
  const { page } = await chatWithProject();
  await askMode(page);
  await send(page, "edit-twice");
  await expect(page.getByTestId("approval-approve-always")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "ask-mode-approve-always", "card");
  await page.getByTestId("approval-approve-always").click();
  await expect(page.getByText("Both edited.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(lastTurn(page).getByTestId("approval-card")).toHaveCount(1);
  await expect(page.getByTestId("approval-decision")).toHaveText("Approved for this thread");
  await expect(page.getByTestId("tool-row")).toHaveCount(2);
  await screenshot(page, "ask-mode-approve-always", "both-edited");
});

test("ask-mode-deny", async () => {
  const { page } = await chatWithProject();
  await askMode(page);
  await send(page, "edit-inside");
  await expect(page.getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "ask-mode-deny", "card");
  await page.getByTestId("approval-deny").click();
  await expect(page.getByTestId("approval-decision")).toHaveText("Denied");
  const row = page.getByTestId("tool-row");
  await expect(row).toHaveAttribute("data-state", "error", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expand(row);
  await expect(row).toContainText("Denied by the user.");
  await screenshot(page, "ask-mode-deny", "denied");
});

test("outside-cwd-guard", async () => {
  const { page, repo: path } = await chatWithProject();
  const outside = join(realPath(dirname(path)), "outside.txt");
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, "write-outside");
  const card = page.getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(card).toContainText("Writes outside the project:");
  await expect(card).toContainText(outside);
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  const reason = (await card.getByText("Writes outside the project:").textContent())?.trim() ?? "";
  await screenshot(page, "outside-cwd-guard", "card");
  await page.getByTestId("approval-deny").click();
  await expect(page.getByTestId("approval-decision")).toHaveText("Denied");
  await expect(page.getByTestId("tool-row")).toHaveAttribute("data-state", "error", {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  expect(existsSync(outside)).toBe(false);
  evidence("outside-cwd-guard", {
    mode: "auto",
    reason,
    path: outside,
    approveAlwaysOffered: false,
  });
  await screenshot(page, "outside-cwd-guard", "denied");
});

test("mode-switch-mid-thread", async () => {
  const { page } = await chatWithProject();
  await send(page, "edit-inside");
  await expect(page.getByText("Done.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  await expect(page.getByTestId("chat-mode-badge")).toHaveText("Auto");
  await screenshot(page, "mode-switch-mid-thread", "turn-1-auto");
  await askMode(page);
  await expect(page.getByTestId("chat-mode-badge")).toHaveText("Ask");
  await screenshot(page, "mode-switch-mid-thread", "switched-to-ask");
  await send(page, "edit-inside");
  await expect(lastTurn(page).getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "mode-switch-mid-thread", "turn-2-card");
  await page.getByTestId("approval-approve").click();
  await completed(page);
});

test("interrupt", async () => {
  const { page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "interrupt", "running");
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_USER, {
    timeout: INTERRUPT_TIMEOUT_MS,
  });
  await expect(page.getByTestId("composer-send")).toBeVisible();
  await screenshot(page, "interrupt", "interrupted");
  await send(page, "echo again");
  await expect(page.getByText("You said: echo again")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await screenshot(page, "interrupt", "next-turn");
});

test("interrupt-during-approval", async () => {
  const { page } = await chatWithProject();
  await askMode(page);
  await send(page, "edit-inside");
  await expect(page.getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "interrupt-during-approval", "card");
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("approval-decision")).toHaveText("Cancelled", {
    timeout: INTERRUPT_TIMEOUT_MS,
  });
  await expect(page.getByTestId("turn-interrupted")).toBeVisible();
  await expect(page.getByTestId("thread-row")).toHaveAttribute("data-status", "idle");
  await screenshot(page, "interrupt-during-approval", "cancelled");
});

test("turn-failed", async () => {
  const { page } = await chatWithProject();
  await send(page, "fail");
  await expect(page.getByTestId("turn-error")).toHaveText("Simulated agent failure", {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(assistant(page)).toContainText("Starting.");
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
  await screenshot(page, "turn-failed", "failed");
  await send(page, "echo ok");
  await expect(page.getByText("You said: echo ok")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await screenshot(page, "turn-failed", "follow-up");
});

test("send-blocked-while-running", async () => {
  const { page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-send")).toHaveCount(0);
  await expect(page.getByTestId("composer-stop")).toBeVisible();
  await screenshot(page, "send-blocked-while-running", "running");
  const input = page.getByTestId("composer-input");
  await input.fill("second");
  await input.press("Enter");
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  await screenshot(page, "send-blocked-while-running", "enter-ignored");
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("turn-interrupted")).toBeVisible({ timeout: INTERRUPT_TIMEOUT_MS });
  await screenshot(page, "send-blocked-while-running", "stopped");
});

test("rename-thread", async () => {
  const { page } = await chatWithProject();
  await send(page, "echo hi");
  await completed(page);
  const row = page.getByTestId("thread-row");
  await row.dblclick();
  const input = page.getByTestId("thread-rename-input");
  await input.fill("Renamed thread");
  await input.press("Enter");
  await expect(row).toHaveText("Renamed thread");
  await screenshot(page, "rename-thread", "renamed");
  await row.dblclick();
  await input.fill("");
  await input.press("Enter");
  await expect(input).toBeVisible();
  await screenshot(page, "rename-thread", "empty-rejected");
  await input.press("Escape");
  await page.reload();
  await expect(page.getByTestId("thread-row")).toHaveText("Renamed thread", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "rename-thread", "after-reload");
});

test("resume-after-restart", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const path = repo();
  const first = await chat({ dataDir });
  await addProject(first, path);
  await send(first.page, "echo first");
  await expect(first.page.getByText("You said: echo first")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(first.page);
  const id = await threadId(first.page);
  await screenshot(first.page, "resume-after-restart", "before-close");
  await first.app.close();

  const second = await chat({ dataDir });
  const { page } = second;
  await expect(page.getByTestId("project-row")).toHaveText(repoName(path), { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("thread-row")).toBeVisible();
  await page.getByTestId("thread-row").click();
  await expect(page.getByText("You said: echo first")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "resume-after-restart", "history");
  await send(page, "resume");
  const sessionId = `${SESSION_PREFIX}${id}`;
  await expect(page.getByText(`Session ${sessionId} resumed from ${sessionId}.`)).toBeVisible({
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  evidence("resume-after-restart", { threadId: id, sessionId, resumedFrom: sessionId });
  await screenshot(page, "resume-after-restart", "resumed");
});

test("restart-mid-turn", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const path = repo();
  const first = await chat({ dataDir });
  await addProject(first, path);
  await send(first.page, "hang");
  await expect(first.page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const id = await threadId(first.page);
  await screenshot(first.page, "restart-mid-turn", "running");
  await first.app.close();

  const second = await chat({ dataDir });
  const { page } = second;
  await page.getByTestId("thread-row").click();
  await expect(page.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART, {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(page.getByTestId("composer-input")).toBeEditable();
  await page.getByTestId("composer-input").fill("x");
  await expect(page.getByTestId("composer-send")).toBeEnabled();
  await page.getByTestId("composer-input").fill("");
  await page.waitForTimeout(NO_RESTART_WAIT_MS);
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
  expect(second.output()).toContain(RECOVERED_LOG);
  evidence("restart-mid-turn", {
    threadId: id,
    recoveredLogLine: second.output().split("\n").find((l) => l.includes(RECOVERED_LOG))?.trim(),
    interruptedText: INTERRUPTED_BY_RESTART,
    turnRunningAfterWaitMs: { waitMs: NO_RESTART_WAIT_MS, count: 0 },
  });
  await screenshot(page, "restart-mid-turn", "interrupted");
});

test("stream-survives-server-respawn", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const { page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const pid = await serverPid(page);
  await screenshot(page, "stream-survives-server-respawn", "running");
  process.kill(pid);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await screenshot(page, "stream-survives-server-respawn", "disconnected");
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  await expect(page.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART, {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(page.getByText(WORKING)).toHaveCount(1);
  const workingOccurrences = await page.evaluate(
    (w) => document.body.innerText.split(w).length - 1,
    WORKING,
  );
  expect(workingOccurrences).toBe(1);
  const newPid = await serverPid(page);
  await screenshot(page, "stream-survives-server-respawn", "interrupted");
  await send(page, "echo after");
  await expect(page.getByText("You said: echo after")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  evidence("stream-survives-server-respawn", {
    killedServerPid: pid,
    respawnedServerPid: newPid,
    interruptedText: INTERRUPTED_BY_RESTART,
    workingOccurrences,
  });
  await screenshot(page, "stream-survives-server-respawn", "next-turn");
});

test("project-folder-missing", async () => {
  const { page, repo: path } = await chatWithProject();
  const stored = realPath(path);
  rmSync(path, { recursive: true, force: true });
  await send(page, "echo x");
  await expect(page.getByTestId("turn-error")).toHaveText(`Project folder not found: ${stored}`, {
    timeout: UI_TIMEOUT_MS,
  });
  await screenshot(page, "project-folder-missing", "failed");
});
