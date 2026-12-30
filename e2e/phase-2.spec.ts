import { showSidebarTab } from "./helpers/sidebar-tab";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc, threadFacts } from "./helpers/observe";
import {
  addProject,
  FIXTURES_DIR,
  launchChat,
  makeGitRepo,
  realPath,
  repoName,
  send,
  serverPid,
  stubFolderDialog,
} from "./helpers/project";
import { openSteps } from "./helpers/steps";
import {
  bashCommandsOf,
  CHEAPEST_MODEL_ID,
  GUARD_POLL_MS,
  guardApprovals,
  judgeGuardedBash,
  killAndSettle,
  OUTSIDE_REASON,
  pickCheapestModel,
  setAskMode,
  stopGuardThenKill,
} from "./helpers/live-ui";
import { LIVE_HOMES_ROOT, LIVE_LINKED_NAMES, LIVE_SANDBOX_TEMP_ROOTS, LIVE_SECOND_ACCOUNT_REL, makeLiveHome } from "./helpers/live-home";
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
const INTERRUPTED_BY_USER = "Stopped";
const INTERRUPTED_BY_RESTART = "Aftermath restarted while Claude was working";
/** Shown in the turn when the stored Claude session is gone and a fresh one was used. */
const FRESH_SESSION_NOTICE = "Previous Claude session not found; started a fresh session.";
const FRESH_SESSION_LOG = "resume session not found; retrying with a fresh session";
const SCRIPTED_BADGE = "Scripted";
const EXTERNAL_LINK = "https://example.com/docs";
const MAIL_LINK = "mailto:team@example.com";
const WORKING = "Working on it…";
const OUTSIDE_PREFIX = "Writes outside the project: ";
/** The engine's failure text for an adapter stream that ends with no terminal event. */
const NO_RESULT_MESSAGE = "The agent stopped without a result.";
/** The headline of a failed turn (turn-end.ts); its reason is the line under it. */
const SESSION_ERROR = "Claude stopped before finishing";
/** The way to send it again under a turn that ended without a reply, inside the assistant message. */
const RETRY_LABEL = "Start over";
const ABSOLUTE_OUTSIDE = "/tmp/aftermath-e2e-abs-outside.txt";
/** Shown verbatim: the gate fails closed on a target it cannot resolve. */
const N1_TARGET = "L/../missing/../dang";
const RESUME_LINE = /^Session (\S+) resumed from (\S+)\.$/;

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

const turns = (page: Page) => page.locator("[data-turn-state]");
const lastTurn = (page: Page) => turns(page).last();
const assistant = (page: Page) => page.getByTestId("message-assistant").last();

async function completed(page: Page): Promise<void> {
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
  // These specs read what is inside a finished turn's steps: open them, as the owner would.
  await openSteps(page);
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

/** The single interrupted `hang` turn, exactly as streamed: nothing replayed, nothing lost. */
async function exactlyOneInterruptedHang(page: Page, text: string): Promise<void> {
  await expect(page.getByTestId("turn-interrupted")).toHaveText(text, { timeout: UI_TIMEOUT_MS });
  await expect(turns(page)).toHaveCount(1);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  await expect(page.getByTestId("message-user")).toHaveText("hang");
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(1);
  await expect(page.getByTestId("turn-error")).toHaveCount(0);
  // A restart offers ways on; the owner's own Stop does not (turn-end.ts).
  const retry = text === INTERRUPTED_BY_USER ? "" : `Continue${RETRY_LABEL}`;
  await expect(page.getByTestId("turn-retry")).toHaveCount(retry === "" ? 0 : 1);
  // The whole assistant message: a replayed or dropped delta changes this text.
  await expect(assistant(page)).toHaveText(`${WORKING}${text}${retry}`);
}

/** A pending Ask-mode approval that a restart/respawn turned into Cancelled + Interrupted. */
async function cancelledApproval(page: Page): Promise<void> {
  await expect(page.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART, { timeout: UI_TIMEOUT_MS });
  await openSteps(page);
  await expect(page.getByTestId("approval-decision")).toHaveText("Cancelled");
  await expect(page.getByTestId("approval-approve")).toHaveCount(0);
  await expect(page.getByTestId("approval-deny")).toHaveCount(0);
  await expect(page.getByTestId("approval-card")).toHaveCount(1);
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(1);
  await expect(page.getByTestId("thread-row")).toHaveAttribute("data-status", "idle");
}

/** After a restart or respawn the thread takes a fresh turn, which ends cleanly. */
async function nextTurnWorks(page: Page, text: string, userMessages: number): Promise<void> {
  await send(page, text);
  await expect(assistant(page)).toHaveText(`You said: ${text}`, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("message-user")).toHaveCount(userMessages);
  await expect(turns(page)).toHaveCount(userMessages);
}

/**
 * Sends an outside-cwd write fixture in Ask mode and checks the card: Approve · Deny, never
 * "Approve always for this thread", with exactly `expectedPath`, and "Always allow this folder"
 * only when the target resolves (`folderOffered`). Ask mode, because every e2e repo lives under
 * the OS temp dir, which Auto lets a write into without asking (auto-mode approvals); in Ask an
 * outside write asks wherever it lands. Denies it and returns what the UI showed.
 */
async function outsideGuard(
  page: Page,
  name: string,
  fixture: string,
  expectedPath: string,
  folderOffered = true,
): Promise<Record<string, unknown>> {
  await askMode(page);
  await send(page, fixture);
  const card = page.getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const reasonLine = card.getByText(OUTSIDE_PREFIX.trim());
  await expect(reasonLine).toHaveText(`${OUTSIDE_PREFIX}${expectedPath}`);
  await expect(page.getByTestId("approval-approve")).toHaveCount(1);
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  await expect(page.getByTestId("approval-allow-folder")).toHaveCount(folderOffered ? 1 : 0);
  const observed = {
    mode: (await page.getByTestId("permission-toggle").textContent())?.trim(),
    reason: (await reasonLine.textContent())?.trim(),
    approveOffered: (await page.getByTestId("approval-approve").count()) === 1,
    approveAlwaysOffered: (await page.getByTestId("approval-approve-always").count()) > 0,
    allowFolderOffered: (await page.getByTestId("approval-allow-folder").count()) > 0,
  };
  await screenshot(page, name, "card");
  await page.getByTestId("approval-deny").click();
  await completed(page);
  await expect(page.getByTestId("approval-decision")).toHaveText("Denied");
  await expect(page.getByTestId("tool-row")).toHaveAttribute("data-state", "error", {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  await screenshot(page, name, "denied");
  return observed;
}

test("scripted-agent-switch", async () => {
  const scripted = await chat();
  await expect.poll(() => scripted.output(), { timeout: UI_TIMEOUT_MS }).toContain(SCRIPTED_LOG);
  const path = repo();
  await addProject(scripted, path);
  // The scripted agent answers from its fixture, which only it can do.
  await send(scripted.page, "echo scripted");
  await expect(assistant(scripted.page)).toHaveText("You said: echo scripted", { timeout: UI_TIMEOUT_MS });
  // A scripted build says so next to the agent picker.
  await expect(scripted.page.getByTestId("agent-scripted-badge")).toHaveText(SCRIPTED_BADGE);
  await screenshot(scripted.page, "scripted-agent-switch", "scripted-reply");
  const plain = await launchApp();
  apps.push(plain);
  await expect.poll(() => plain.output(), { timeout: UI_TIMEOUT_MS }).toContain(SDK_LOG);
  expect(plain.output()).not.toContain(SCRIPTED_LOG);
  // Same repo, real-SDK build: the draft is offered but no message is sent (no money spent).
  await addProject(plain, path);
  await expect(plain.page.getByTestId("agent-picker")).toBeVisible();
  await expect(plain.page.getByTestId("agent-scripted-badge")).toHaveCount(0);
  await screenshot(plain.page, "scripted-agent-switch", "sdk-draft");
  const line = (out: string, needle: string) =>
    out.split("\n").find((l) => l.includes(needle))?.trim() ?? null;
  evidence("scripted-agent-switch", {
    withScriptedEnv: line(scripted.output(), SCRIPTED_LOG),
    withoutScriptedEnv: line(plain.output(), SDK_LOG),
    scriptedReply: (await assistant(scripted.page).textContent())?.trim(),
    scriptedBadge: (await scripted.page.getByTestId("agent-scripted-badge").textContent())?.trim(),
    sdkBadgeCount: await plain.page.getByTestId("agent-scripted-badge").count(),
  });
});

test("add-project", async () => {
  const launched = await chat();
  const path = repo();
  await addProject(launched, path);
  const { page } = launched;
  await showSidebarTab(page, "projects");
  await expect(page.getByTestId("sidebar-project")).toHaveAttribute("data-project-name", repoName(path));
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
  await expect(page.getByTestId("sidebar-project")).toHaveCount(0);
  await screenshot(page, "add-project-cancel", "cancelled");
});

test("add-project-rejects-non-git", async () => {
  const { app, page } = await chat();
  // No repository in it either: a folder around a single one means that one.
  const plain = join(dirname(repo()), "plain");
  mkdirSync(plain);
  await stubFolderDialog(app, plain);
  await page.getByTestId("add-project").click();
  await expect(page.getByTestId("sidebar-error")).toContainText("Not a git repository");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(0);
  await screenshot(page, "add-project-rejects-non-git", "rejected");
});

test("add-project-duplicate", async () => {
  const launched = await chat();
  const path = repo();
  await addProject(launched, path);
  await screenshot(launched.page, "add-project-duplicate", "first");
  await addProject(launched, path);
  await showSidebarTab(launched.page, "projects");
  await expect(launched.page.getByTestId("sidebar-project")).toHaveCount(1);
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
  expect(keyword!.computed, "code tokens use the dark Shiki palette").toBe(hexToRgb(keyword!.dark));
  await expect(page.getByTestId("thread-row").getByTestId("thread-row-title")).toHaveText("markdown");
  // AFT-651: an idle chat's model chip opens its menu (switch model or agent from the next turn).
  const pill = page.getByTestId("composer-controls").getByTestId("agent-picker");
  await expect(pill).toHaveAttribute("aria-haspopup", "dialog");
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
  await expect(row.getByRole("button").first()).toHaveAttribute("title", "pnpm test");
  await expect(row).toHaveAttribute("data-state", "done");
  await expand(row);
  await expect(row).toContainText("3 passed");
  await screenshot(page, "tool-and-reasoning", "tool-expanded");
});

test("chat-no-horizontal-scroll", async () => {
  const { page } = await chatWithProject();
  await send(page, "commands");
  await completed(page);
  // An over-wide line in the transcript must never let a sideways swipe shift the whole chat.
  await page.evaluate(() => {
    const wide = document.createElement("div");
    wide.dataset.testid = "probe-wide";
    wide.style.width = "4000px";
    wide.style.height = "8px";
    document.querySelector(".turn-scroll [data-testid='tool-row']")!.closest("[data-testid='command-group']")!.appendChild(wide);
  });
  const log = page.locator('[role="log"]').first();
  const box = (await log.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(600, 0);
  await page.waitForTimeout(300);
  const lefts = await page.evaluate(() => {
    const out: number[] = [];
    let el: HTMLElement | null = document.querySelector(".turn-scroll");
    while (el !== null && el !== document.body) {
      out.push(el.scrollLeft);
      el = el.parentElement;
    }
    return out;
  });
  expect(lefts.every((l) => l === 0), `scrollLeft along the chain: ${lefts.join(",")}`).toBe(true);
  expect(await page.locator(".turn-scroll").evaluate((el) => getComputedStyle(el).overflowX)).toBe("hidden");
  expect(await log.evaluate((el) => getComputedStyle(el).overflowX)).toBe("hidden");
});

// A command with no description is shown as it was typed: in a group, a long one ends in "…" like
// any other row, and does not push the group out of its card (owner's report 2026-12-27).
test("command-group-long-command-stays-inside", async () => {
  const { page } = await chatWithProject();
  await send(page, "commands");
  await completed(page);
  await openSteps(page);
  const group = page.getByTestId("command-group");
  const row = group.getByTestId("tool-row").nth(1);
  await expect(row).toBeVisible();
  const words = row.locator("[data-slot=step-detail]");
  await words.evaluate((el) => {
    el.textContent = `grep -rn "heavy" ${"packages/server/src/kanban/verify-dag.test.ts ".repeat(12)}`;
  });
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)));
  const right = async (l: typeof row): Promise<number> => l.evaluate((el) => el.getBoundingClientRect().right);
  await screenshot(page, "command-group-long-command-stays-inside", "long-command");
  // Against the composer, which is as wide as the chat's column: the group itself could grow with the row.
  const column = await right(page.getByTestId("composer").first());
  for (const [name, l] of [["group", group], ["row", row], ["words", words]] as const) {
    expect(await right(l), `the ${name} ends inside the chat's column`).toBeLessThanOrEqual(column + 0.5);
  }
  expect(await words.evaluate((el) => el.scrollWidth > el.clientWidth), "the words are cut with an ellipsis").toBe(true);
});

test("command-group-and-copy", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "commands");
  // While running: one live line with the mark at work and a clock.
  await expect(page.getByTestId("turn-running")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-elapsed")).toHaveText(/^\d+s$/);
  // The clock is not announced every second: it is hidden from assistive tech.
  await expect(page.getByTestId("turn-elapsed")).toHaveAttribute("aria-hidden", "true");
  await screenshot(page, "command-group-and-copy", "running");
  await expect(page.getByText("Two folders:")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  // Two consecutive commands fold into one group, each line reading its own description.
  const group = page.getByTestId("command-group");
  await expect(group).toHaveCount(1);
  await expect(group).toContainText("Ran 2 commands");
  const rows = group.getByTestId("tool-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Found folders whose name starts with posely-f");
  await expect(rows.nth(0).getByRole("button").first()).toHaveAttribute("title", "ls -d posely-f*");
  await expect(rows.nth(1)).toContainText("Counted top-level files in each folder");
  await screenshot(page, "command-group-and-copy", "group-open");
  // The group folds and unfolds.
  await group.getByRole("button", { name: /Ran 2 commands/ }).click();
  await expect(rows.nth(0)).toBeHidden();
  await group.getByRole("button", { name: /Ran 2 commands/ }).click();
  await expect(rows.nth(0)).toBeVisible();
  // A row still opens to its transcript: the command after a prompt, then the output.
  await rows.nth(1).getByRole("button").first().click();
  await expect(rows.nth(1)).toContainText("12");
  // Copy puts the agent's prose on the clipboard (the owner's clipboard is restored after).
  const saved = await launched.app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await launched.app.evaluate(({ clipboard }) => clipboard.clear());
    await page.getByTestId("message-actions").getByTestId("message-copy").click();
    await expect
      .poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: UI_TIMEOUT_MS })
      .toBe("Two folders: posely-fe has 12 files, posely-fn has 7.");
    await expect(page.getByTestId("message-actions").getByTestId("message-copy")).toHaveAttribute("aria-label", "Copied");
  } finally {
    await launched.app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  }
  await screenshot(page, "command-group-and-copy", "copied");
  // The message's own copy shows on hover and stays reachable by keyboard (focus shows it too).
  const userCopy = page.getByTestId("message-user-copy");
  await expect(userCopy).toHaveCount(1);
  expect(await userCopy.getAttribute("tabindex"), "the message's copy is in the tab order").toBeNull();
  await userCopy.focus();
  await expect(userCopy).toHaveCSS("opacity", "1");
  // A clipboard that refuses is said, not swallowed: a cross on the button and the status line.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("refused"));
  });
  await page.getByTestId("message-user").hover();
  await userCopy.click();
  await expect(userCopy).toHaveAttribute("data-result", "failed");
  await expect(userCopy).toHaveAttribute("aria-label", "Could not copy");
  await expect(page.getByTestId("copy-announcer")).toHaveText("Could not copy");
  await expect(page.getByTestId("copy-announcer")).toHaveCount(1);
});

test("auto-mode-no-prompt", async () => {
  const { page } = await chatWithProject();
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, "edit-inside");
  await expect(page.getByText("Done.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  const row = page.getByTestId("tool-row");
  await expect(row).toContainText("Edited app.ts");
  await expect(row).toHaveAttribute("data-state", "done");
  await screenshot(page, "auto-mode-no-prompt", "done");
});

test("auto-temp-write-no-prompt", async () => {
  const { page } = await chatWithProject();
  // Auto-mode approvals: the OS temp dirs are writable roots, so Auto writes there unasked.
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  // A file left by an earlier run must not satisfy the check below.
  rmSync(ABSOLUTE_OUTSIDE, { force: true });
  await send(page, "write-absolute");
  await expect(assistant(page)).toContainText("Finished.", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  const row = page.getByTestId("tool-row");
  await expect(row).toHaveAttribute("data-state", "done");
  // The write really happened, with no prompt.
  try {
    expect(existsSync(ABSOLUTE_OUTSIDE)).toBe(true);
  } finally {
    rmSync(ABSOLUTE_OUTSIDE, { force: true });
  }
  await screenshot(page, "auto-temp-write-no-prompt", "done");
  evidence("auto-temp-write-no-prompt", { fixturePath: ABSOLUTE_OUTSIDE, approvalCards: 0, toolState: "done" });
});

test("ask-mode-approve", async () => {
  const { page } = await chatWithProject();
  await askMode(page);
  await send(page, "edit-inside");
  await expect(page.getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.locator('[data-testid="thread-row"][data-status="awaiting-approval"]')).toHaveCount(1);
  await screenshot(page, "ask-mode-approve", "card");
  await page.getByTestId("approval-approve").click();
  await completed(page);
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
  await completed(page);
  await expect(page.getByTestId("approval-decision")).toHaveText("Denied");
  const row = page.getByTestId("tool-row");
  await expect(row).toHaveAttribute("data-state", "error", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  // The step says that it did not work, and opens to why.
  await expect(row).toContainText("Could not edit");
  await expand(row);
  await expect(row).toContainText("Denied by the user.");
  await screenshot(page, "ask-mode-deny", "denied");
});

test("outside-cwd-guard", async () => {
  const { page, repo: path } = await chatWithProject();
  const expected = join(realPath(dirname(path)), "outside.txt");
  const observed = await outsideGuard(page, "outside-cwd-guard", "write-outside", expected);
  evidence("outside-cwd-guard", { fixturePath: "../outside.txt", ...observed });
});

test("outside-cwd-absolute", async () => {
  const { page } = await chatWithProject();
  const expected = join(realPath(dirname(ABSOLUTE_OUTSIDE)), "aftermath-e2e-abs-outside.txt");
  const observed = await outsideGuard(page, "outside-cwd-absolute", "write-absolute", expected);
  evidence("outside-cwd-absolute", { fixturePath: ABSOLUTE_OUTSIDE, ...observed });
});

test("outside-cwd-symlink", async () => {
  const { page, repo: path } = await chatWithProject();
  // `linked/escape.txt` is lexically inside the repo, but `linked` points at its parent.
  symlinkSync(dirname(path), join(path, "linked"));
  const expected = join(realPath(dirname(path)), "escape.txt");
  const observed = await outsideGuard(page, "outside-cwd-symlink", "write-via-link", expected);
  evidence("outside-cwd-symlink", { fixturePath: "linked/escape.txt", link: "linked -> <repo>/..", ...observed });
});

test("outside-cwd-dangling-link", async () => {
  const { page, repo: path } = await chatWithProject();
  // A link inside the repo whose (missing) target is outside it: a write would create that target.
  const target = join(dirname(path), "dangling-target.txt");
  symlinkSync(target, join(path, "dang.txt"));
  const expected = join(realPath(dirname(path)), "dangling-target.txt");
  const observed = await outsideGuard(page, "outside-cwd-dangling-link", "write-dangling", expected);
  evidence("outside-cwd-dangling-link", {
    fixturePath: "dang.txt",
    link: "dang.txt -> <repo>/../dangling-target.txt (missing)",
    ...observed,
  });
});

test("outside-cwd-dotdot-after-missing", async () => {
  const { page, repo: path } = await chatWithProject();
  // `L/../missing/../dang`: lexically `<repo>/dang` (inside), but the kernel follows L into
  // sub/deep first, so `..` lands in sub, where `dang` links outside. The gate cannot resolve
  // `..` after a missing component, so it fails closed and shows the raw target.
  mkdirSync(join(path, "sub/deep"), { recursive: true });
  symlinkSync("sub/deep", join(path, "L"));
  symlinkSync(join(dirname(path), "n1-outside.txt"), join(path, "sub/dang"));
  // The path cannot be resolved: no folder to remember.
  const observed = await outsideGuard(page, "outside-cwd-dotdot-after-missing", "write-n1", N1_TARGET, false);
  evidence("outside-cwd-dotdot-after-missing", {
    fixturePath: N1_TARGET,
    links: ["L -> sub/deep", "sub/dang -> <repo>/../n1-outside.txt"],
    ...observed,
  });
});

/**
 * Owner request 2026-12-11: a Claude Code worktree (`<repo>/.claude/worktrees/<name>`, made by
 * `git worktree add`) asks once, offering "Always allow this folder" (the worktree) and "Always allow
 * all worktrees of this repo" (`.claude/worktrees`). After "All worktrees", writes there and in a
 * worktree made later go through unasked (Auto); the repo's `.claude/settings.json` still asks, with
 * no folder to remember.
 */
test("claude-worktree-allow-all", async () => {
  const { page, repo: path } = await chatWithProject();
  const root = realPath(path);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid", ...args], { cwd: path, stdio: "ignore" });
  git("worktree", "add", "-q", "-b", "wt1", ".claude/worktrees/wt1");
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");

  // 1. A write in the worktree asks, with both choices.
  await send(page, "write-rel .claude/worktrees/wt1/src/a.txt");
  const pending = page.getByTestId("approval-card").last();
  await expect(pending.getByTestId("approval-allow-worktrees")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(pending.getByTestId("approval-reason")).toHaveText(`${OUTSIDE_PREFIX}${join(root, ".claude/worktrees/wt1/src/a.txt")}`);
  await expect(pending.getByTestId("approval-allow-folder")).toHaveAttribute("title", join(root, ".claude/worktrees/wt1"));
  await expect(pending.getByTestId("approval-allow-worktrees")).toHaveAttribute("title", join(root, ".claude/worktrees"));
  await expect(pending.getByTestId("approval-allow-worktrees")).toHaveAccessibleName("Always allow all worktrees of this repo");
  await expect(pending.getByTestId("approval-worktrees")).toHaveText(
    `All worktrees: remembers ${join(root, ".claude/worktrees")}, new worktrees included.`,
  );
  await screenshot(page, "claude-worktree-allow-all", "asks");

  // 2. "All worktrees" remembers `.claude/worktrees`.
  await pending.getByTestId("approval-allow-worktrees").click();
  await completed(page);
  await expect(page.getByTestId("approval-decision").last()).toHaveText("Approved for this folder", { timeout: UI_TIMEOUT_MS });

  // 3. The same worktree again, and one made after the answer: no new ask.
  git("worktree", "add", "-q", "-b", "wt2", ".claude/worktrees/wt2");
  await send(page, "write-rel .claude/worktrees/wt1/src/b.txt");
  await expect(turns(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await send(page, "write-rel .claude/worktrees/wt2/c.txt");
  await expect(turns(page)).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(1);
  await screenshot(page, "claude-worktree-allow-all", "remembered");

  // 4. The repo's Claude config still asks, with nothing to remember.
  await send(page, "write-rel .claude/settings.json");
  const config = page.getByTestId("approval-card").last();
  await expect(page.getByTestId("approval-card")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(config.getByTestId("approval-deny")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(config.getByTestId("approval-allow-folder")).toHaveCount(0);
  await expect(config.getByTestId("approval-allow-worktrees")).toHaveCount(0);
  await screenshot(page, "claude-worktree-allow-all", "config-asks");
  await config.getByTestId("approval-deny").click();
  await completed(page);
  await expect(page.getByTestId("approval-decision").last()).toHaveText("Denied", { timeout: UI_TIMEOUT_MS });
  evidence("claude-worktree-allow-all", {
    firstAsk: { folderOffered: true, worktreesOffered: true },
    remembered: join(root, ".claude/worktrees"),
    laterWritesAsked: false,
    newWorktreeAsked: false,
    claudeSettingsAsk: { folderOffered: false, worktreesOffered: false, decision: "deny" },
  });
});

test("inside-symlink-no-prompt", async () => {
  const { page, repo: path } = await chatWithProject();
  // Control: a link that stays inside the repo must not prompt in Auto.
  symlinkSync(join(path, "src"), join(path, "inlink"));
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, "write-inside-link");
  await expect(assistant(page)).toContainText("Linked write done.", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  const row = page.getByTestId("tool-row");
  await expect(row).toContainText("Wrote new.ts");
  await expect(row.getByRole("button").first()).toHaveAttribute("title", /inlink\/new\.ts/);
  await expect(row).toHaveAttribute("data-state", "done");
  await screenshot(page, "inside-symlink-no-prompt", "no-card");
});

test("approve-always-does-not-cover-outside", async () => {
  const { page, repo: path } = await chatWithProject();
  // `inlink` stays inside the repo, so `inlink/new.ts` is an inside Write.
  symlinkSync(join(path, "src"), join(path, "inlink"));
  await askMode(page);
  // 1. Remember `Write` itself: Approve always on an inside Write.
  await send(page, "write-inside-link");
  await expect(page.getByTestId("approval-approve-always")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("approval-card")).toContainText("Write");
  await page.getByTestId("approval-approve-always").click();
  await expect(assistant(page)).toContainText("Linked write done.", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-decision")).toHaveText("Approved for this thread");
  await screenshot(page, "approve-always-does-not-cover-outside", "write-approved-always");
  // 2. Proof that `Write` is remembered: the same inside Write runs with no card.
  await send(page, "write-inside-link");
  await expect(assistant(page)).toContainText("Linked write done.", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(lastTurn(page).getByTestId("approval-card")).toHaveCount(0);
  await expect(page.getByTestId("approval-card")).toHaveCount(1);
  await screenshot(page, "approve-always-does-not-cover-outside", "write-remembered");
  // 3. An outside Write of the same, remembered tool still asks: Approve · Deny only.
  await send(page, "write-outside");
  // Pending, it is pinned above the composer, not inline in its turn.
  const card = page.getByTestId("pending-approvals").getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(card.getByText(OUTSIDE_PREFIX.trim())).toHaveText(
    `${OUTSIDE_PREFIX}${join(realPath(dirname(path)), "outside.txt")}`,
  );
  await expect(card.getByTestId("approval-approve")).toHaveCount(1);
  await expect(card.getByTestId("approval-deny")).toHaveCount(1);
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  await screenshot(page, "approve-always-does-not-cover-outside", "outside-still-asks");
  evidence("approve-always-does-not-cover-outside", {
    rememberedTool: "Write",
    cardsPerTurn: [
      await turns(page).nth(0).getByTestId("approval-card").count(),
      await turns(page).nth(1).getByTestId("approval-card").count(),
      await turns(page).nth(2).getByTestId("approval-card").count(),
    ],
    outsideCardButtons: {
      approve: await card.getByTestId("approval-approve").count(),
      deny: await card.getByTestId("approval-deny").count(),
      approveAlways: await card.getByTestId("approval-approve-always").count(),
    },
    outsideReason: (await card.getByText(OUTSIDE_PREFIX.trim()).textContent())?.trim(),
  });
  await card.getByTestId("approval-deny").click();
  await completed(page);
});

test("mode-switch-mid-thread", async () => {
  const { page } = await chatWithProject();
  await send(page, "edit-inside");
  await expect(page.getByText("Done.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await screenshot(page, "mode-switch-mid-thread", "turn-1-auto");
  await askMode(page);
  await expect(page.getByTestId("permission-toggle")).toHaveText("Ask");
  await screenshot(page, "mode-switch-mid-thread", "switched-to-ask");
  await send(page, "edit-inside");
  await expect(page.getByTestId("pending-approvals").getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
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
  // The owner's own Stop: "Stopped", no error, no Retry nag.
  await expect(page.getByTestId("turn-interrupted")).toHaveAttribute("data-kind", "stopped");
  await expect(page.getByTestId("turn-retry")).toHaveCount(0);
  await expect(page.getByTestId("turn-error")).toHaveCount(0);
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
  const { launched, page } = await chatWithProject();
  await send(page, "fail");
  await expect(page.getByTestId("turn-error")).toHaveText(`${SESSION_ERROR}Simulated agent failure`, {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(assistant(page)).toContainText("Starting.");
  // The failed last turn offers Retry, after its reason.
  await expect(page.getByTestId("turn-retry")).toHaveText(RETRY_LABEL);
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(0);
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "failed");
  const id = await threadId(page);
  const facts = threadFacts(launched.dataDir, id);
  expect(facts.terminalsPerTurn).toEqual([1]);
  expect(facts.eventTypes["turn-failed"]).toBe(1);
  await screenshot(page, "turn-failed", "failed");
  await send(page, "echo ok");
  await expect(page.getByText("You said: echo ok")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("turn-error")).toHaveCount(1);
  // Only the last turn offers Retry, and it replied.
  await expect(page.getByTestId("turn-retry")).toHaveCount(0);
  expect(threadFacts(launched.dataDir, id).terminalsPerTurn).toEqual([1, 1]);
  await screenshot(page, "turn-failed", "follow-up");
});

test("turn-without-result", async () => {
  const { launched, page } = await chatWithProject();
  // The adapter's stream ends with no terminal event at all; the engine must close the turn once.
  await send(page, "no-result");
  await expect(page.getByTestId("turn-error")).toHaveText(`${SESSION_ERROR}${NO_RESULT_MESSAGE}`, { timeout: UI_TIMEOUT_MS });
  await expect(assistant(page)).toContainText("Partial answer.");
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "failed");
  await expect(page.getByTestId("turn-error")).toHaveCount(1);
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(0);
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
  await expect(page.getByTestId("thread-row")).toHaveAttribute("data-status", "idle");
  const id = await threadId(page);
  const facts = threadFacts(launched.dataDir, id);
  expect(facts.terminalsPerTurn).toEqual([1]);
  expect(facts.eventTypes["turn-failed"]).toBe(1);
  expect(facts.eventTypes["turn-completed"] ?? 0).toBe(0);
  await screenshot(page, "turn-without-result", "failed");
  await nextTurnWorks(page, "echo ok", 2);
  const after = threadFacts(launched.dataDir, id);
  expect(after.terminalsPerTurn).toEqual([1, 1]);
  evidence("turn-without-result", {
    errorText: (await page.getByTestId("turn-error").textContent())?.trim(),
    terminalsPerTurnAfterNoResult: facts.terminalsPerTurn,
    persistedTerminalTypes: {
      "turn-completed": facts.eventTypes["turn-completed"] ?? 0,
      "turn-failed": facts.eventTypes["turn-failed"] ?? 0,
      "turn-interrupted": facts.eventTypes["turn-interrupted"] ?? 0,
    },
    terminalsPerTurnAfterNextTurn: after.terminalsPerTurn,
  });
  await screenshot(page, "turn-without-result", "next-turn");
});

/** The rows of the thread's queue above the composer, oldest first. */
const queuedRows = (page: Page) => page.getByTestId("queued-message");
/** Rows the server holds in `queued_messages` for the thread (the queue lives there, not in the window). */
function storedQueue(dataDir: string, threadId: string): { text: string; attachments: number }[] {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT text, attachments FROM queued_messages WHERE thread_id = ? ORDER BY position")
      .all(threadId) as { text: string; attachments: string }[];
    return rows.map((r) => ({ text: r.text, attachments: (JSON.parse(r.attachments) as unknown[]).length }));
  } finally {
    db.close();
  }
}
const userTexts = (page: Page) => page.getByTestId("message-user").allTextContents();
const RED_PNG = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/media/red.png");
/** `queue-slow`: about 3 s, then completes; `queue-slow-fail`: about 3 s, then fails. */
const SLOW_TURN_TIMEOUT_MS = 15_000;
const QUEUE_PAUSED_FAILED = "Queue paused: the last turn failed.";
const QUEUE_PAUSED_STOPPED = "Queue paused: the last turn was stopped.";

// Was `send-blocked-while-running`: sending during a turn now queues instead of being ignored.
test("queue-while-running", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  // The send button turns into Queue; Stop stays beside it.
  const sendButton = page.getByTestId("composer-send");
  await expect(sendButton).toHaveAttribute("aria-label", "Queue");
  await expect(sendButton).toHaveAttribute("data-queue", "true");
  await expect(page.getByTestId("composer-stop")).toBeVisible();
  await screenshot(page, "queue-while-running", "running");
  const input = page.getByTestId("composer-input");
  await input.fill("echo second");
  await input.press("Enter");
  await expect(queuedRows(page)).toHaveCount(1);
  await expect(input).toHaveValue("");
  await send(page, "echo third");
  await expect(queuedRows(page)).toHaveCount(2);
  await expect(page.getByTestId("queued-message-text")).toHaveText(["echo second", "echo third"]);
  // Nothing was sent: still the one running turn.
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  const id = await threadId(page);
  expect(storedQueue(launched.dataDir, id).map((q) => q.text)).toEqual(["echo second", "echo third"]);
  await screenshot(page, "queue-while-running", "queued");
  // The queue is the server's: a reload shows it again.
  await page.reload();
  await expect(queuedRows(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "queue-while-running", "after-reload");
  // Stop still interrupts the turn; the queue then waits for the owner.
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("turn-interrupted")).toBeVisible({ timeout: INTERRUPT_TIMEOUT_MS });
  await expect(page.getByTestId("queue-paused")).toHaveText(new RegExp(QUEUE_PAUSED_STOPPED));
  await expect(page.getByTestId("queue-paused")).toHaveAttribute("data-reason", "interrupted");
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  await screenshot(page, "queue-while-running", "paused-after-stop");
  // Send now: the first goes, and the second follows once that turn completed.
  await page.getByTestId("queue-send-now").click();
  await expect(page.getByText("You said: echo third")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  expect(await userTexts(page)).toEqual(["hang", "echo second", "echo third"]);
  await expect(page.getByTestId("queued-messages")).toHaveCount(0);
  expect(storedQueue(launched.dataDir, id)).toEqual([]);
  await screenshot(page, "queue-while-running", "sent");
  evidence("queue-while-running", {
    sendLabelWhileRunning: "Queue",
    queuedBeforeStop: ["echo second", "echo third"],
    pausedReason: "interrupted",
    userMessages: await userTexts(page),
  });
});

test("queue-auto-send-on-completion", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "queue-slow first");
  await expect(page.getByText("Taking a moment.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await send(page, "echo a");
  await send(page, "echo b");
  await expect(page.getByTestId("queued-message-text")).toHaveText(["echo a", "echo b"]);
  await screenshot(page, "queue-auto-send-on-completion", "queued");
  // One per completed turn, oldest first, with no window action.
  await expect(page.getByText("You said: echo b")).toBeVisible({ timeout: SLOW_TURN_TIMEOUT_MS });
  await completed(page);
  expect(await userTexts(page)).toEqual(["queue-slow first", "echo a", "echo b"]);
  await expect(page.getByTestId("queued-messages")).toHaveCount(0);
  await expect(page.getByTestId("queue-paused")).toHaveCount(0);
  const id = await threadId(page);
  const facts = threadFacts(launched.dataDir, id);
  expect(facts.turns).toBe(3);
  expect(facts.eventTypes["turn-completed"]).toBe(3);
  expect(storedQueue(launched.dataDir, id)).toEqual([]);
  await screenshot(page, "queue-auto-send-on-completion", "sent");
  evidence("queue-auto-send-on-completion", { userMessages: await userTexts(page), turns: facts.turns });
});

test("queue-remove-and-edit", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await send(page, "echo keep");
  await page.getByTestId("attach-input").setInputFiles(RED_PNG);
  await expect(page.getByTestId("attachment-chip")).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  await send(page, "echo drop");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(0);
  await expect(page.getByTestId("queued-message-text")).toHaveText(["echo keep", "echo drop"]);
  // One-line rows: the image attachment shows as its thumbnail, loaded through its grant.
  const thumb = queuedRows(page).nth(1).getByTestId("queued-message-thumb");
  await expect(thumb).toHaveCount(1);
  await expect(thumb).toHaveAttribute("data-kind", "image");
  await expect(thumb).toHaveJSProperty("tagName", "IMG", { timeout: UI_TIMEOUT_MS });
  await expect.poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: UI_TIMEOUT_MS }).toBeGreaterThan(0);
  await expect(queuedRows(page).nth(0).getByTestId("queued-message-attachments")).toHaveCount(0);
  const id = await threadId(page);
  expect(storedQueue(launched.dataDir, id)).toEqual([
    { text: "echo keep", attachments: 0 },
    { text: "echo drop", attachments: 1 },
  ]);
  await screenshot(page, "queue-remove-and-edit", "queued");
  // Remove drops it (and its upload) for good.
  await queuedRows(page).nth(1).getByTestId("queued-message-remove").click();
  await expect(page.getByTestId("queued-message-text")).toHaveText(["echo keep"]);
  expect(storedQueue(launched.dataDir, id)).toEqual([{ text: "echo keep", attachments: 0 }]);
  const storedAttachments = (): number => {
    const db = new DatabaseSync(join(launched.dataDir, "aftermath.db"), { readOnly: true });
    try {
      return (db.prepare("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n;
    } finally {
      db.close();
    }
  };
  // The upload goes with it (the row may update in the window a moment before the discard ends).
  await expect.poll(storedAttachments, { timeout: UI_TIMEOUT_MS }).toBe(0);
  const pendingAttachments = storedAttachments();
  await screenshot(page, "queue-remove-and-edit", "removed");
  // Edit takes it back into the composer and out of the queue.
  await queuedRows(page).first().getByTestId("queued-message-edit").click();
  await expect(page.getByTestId("composer-input")).toHaveValue("echo keep");
  await expect(page.getByTestId("queued-messages")).toHaveCount(0);
  expect(storedQueue(launched.dataDir, id)).toEqual([]);
  await screenshot(page, "queue-remove-and-edit", "edited");
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("turn-interrupted")).toBeVisible({ timeout: INTERRUPT_TIMEOUT_MS });
  // Nothing was left to send: no pause, and the edited text is still the owner's to send.
  await expect(page.getByTestId("queue-paused")).toHaveCount(0);
  await page.getByTestId("composer-send").click();
  await expect(page.getByText("You said: echo keep")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  expect(await userTexts(page)).toEqual(["hang", "echo keep"]);
  evidence("queue-remove-and-edit", { removed: "echo drop", edited: "echo keep", attachmentsLeft: pendingAttachments });
});

test("queue-pause-on-failure", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "queue-slow-fail");
  await expect(page.getByText("Starting.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await send(page, "echo after");
  await expect(queuedRows(page)).toHaveCount(1);
  await expect(page.getByTestId("turn-error")).toHaveText(`${SESSION_ERROR}Simulated agent failure`, { timeout: SLOW_TURN_TIMEOUT_MS });
  // The failed turn holds the queue back and says so.
  await expect(page.getByTestId("queue-paused")).toHaveText(new RegExp(QUEUE_PAUSED_FAILED));
  await expect(page.getByTestId("queue-paused")).toHaveAttribute("data-reason", "failed");
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  await expect(queuedRows(page)).toHaveCount(1);
  const id = await threadId(page);
  expect(storedQueue(launched.dataDir, id).map((q) => q.text)).toEqual(["echo after"]);
  await screenshot(page, "queue-pause-on-failure", "paused");
  await page.getByTestId("queue-send-now").click();
  await expect(page.getByText("You said: echo after")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("queued-messages")).toHaveCount(0);
  expect(await userTexts(page)).toEqual(["queue-slow-fail", "echo after"]);
  await screenshot(page, "queue-pause-on-failure", "sent-now");
  evidence("queue-pause-on-failure", { pausedReason: "failed", userMessages: await userTexts(page) });
});

/** Attachments rows in the thread's data dir: (pending, bound to `threadId`). */
function storedAttachmentStates(dataDir: string, threadId: string): { pending: number; bound: number } {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const pending = (db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE thread_id IS NULL").get() as { n: number }).n;
    const bound = (db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE thread_id = ?").get(threadId) as { n: number }).n;
    return { pending, bound };
  } finally {
    db.close();
  }
}

test("queue-paused-after-restart", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const path = repo();
  const first = await chat({ dataDir });
  await addProject(first, path);
  await send(first.page, "hang");
  await expect(first.page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await send(first.page, "echo after restart");
  await expect(queuedRows(first.page)).toHaveCount(1);
  const id = await threadId(first.page);
  await screenshot(first.page, "queue-paused-after-restart", "queued-before-close");
  // The app goes away under the running turn: the queue it leaves must not send on its own.
  await first.app.close();
  expect(storedQueue(dataDir, id).map((q) => q.text)).toEqual(["echo after restart"]);

  const second = await chat({ dataDir });
  const { page } = second;
  await expect(page.getByTestId("thread-row")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await page.getByTestId("thread-row").click();
  await expect(page.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("queue-paused")).toHaveAttribute("data-reason", "interrupted");
  await expect(page.getByTestId("queued-message-text")).toHaveText(["echo after restart"]);
  await page.waitForTimeout(NO_RESTART_WAIT_MS);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  await screenshot(page, "queue-paused-after-restart", "paused");
  await page.getByTestId("queue-send-now").click();
  await expect(page.getByText("You said: echo after restart")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  expect(await userTexts(page)).toEqual(["hang", "echo after restart"]);
  expect(storedQueue(dataDir, id)).toEqual([]);
  await screenshot(page, "queue-paused-after-restart", "sent-now");
  evidence("queue-paused-after-restart", { pausedReason: "interrupted", userMessages: await userTexts(page) });
});

test("queue-edit-with-attachments", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await page.getByTestId("attach-input").setInputFiles(RED_PNG);
  await expect(page.getByTestId("attachment-chip")).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  await send(page, "echo with picture");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(0);
  await expect(queuedRows(page).first().getByTestId("queued-message-thumb")).toHaveCount(1);
  const id = await threadId(page);
  expect(storedQueue(launched.dataDir, id)).toEqual([{ text: "echo with picture", attachments: 1 }]);
  await screenshot(page, "queue-edit-with-attachments", "queued");
  // Edit: text and attachment come back; the upload is kept (still pending), not discarded.
  await queuedRows(page).first().getByTestId("queued-message-edit").click();
  await expect(page.getByTestId("composer-input")).toHaveValue("echo with picture");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(1);
  await expect(page.getByTestId("attachment-chip")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("queued-messages")).toHaveCount(0);
  expect(storedAttachmentStates(launched.dataDir, id)).toEqual({ pending: 1, bound: 0 });
  await screenshot(page, "queue-edit-with-attachments", "edited");
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("turn-interrupted")).toBeVisible({ timeout: INTERRUPT_TIMEOUT_MS });
  // Sent from the composer, the same upload goes with it.
  await page.getByTestId("composer-send").click();
  await expect(page.getByText("You said: echo with picture")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect.poll(() => storedAttachmentStates(launched.dataDir, id), { timeout: UI_TIMEOUT_MS }).toEqual({ pending: 0, bound: 1 });
  evidence("queue-edit-with-attachments", { attachmentsAfterSend: storedAttachmentStates(launched.dataDir, id) });
});

test("queue-send-now-races-auto-send", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "queue-slow first");
  await expect(page.getByText("Taking a moment.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await send(page, "echo a");
  await send(page, "echo b");
  await expect(queuedRows(page)).toHaveCount(2);
  const id = await threadId(page);
  // Send now in bursts, straight to the server, across the slow turn's end and the auto-sends:
  // whoever wins, each queued message is sent exactly once, in order.
  const burst = () => Promise.all(Array.from({ length: 5 }, () => rawRpc(page, "SendQueuedNow", { threadId: id })));
  const results: { ok: boolean }[] = [];
  const deadline = Date.now() + SLOW_TURN_TIMEOUT_MS;
  while (Date.now() < deadline && storedQueue(launched.dataDir, id).length > 0) {
    results.push(...(await burst()));
    await page.waitForTimeout(25);
  }
  await expect(page.getByText("You said: echo b")).toBeVisible({ timeout: SLOW_TURN_TIMEOUT_MS });
  await completed(page);
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  expect(await userTexts(page)).toEqual(["queue-slow first", "echo a", "echo b"]);
  const facts = threadFacts(launched.dataDir, id);
  expect(facts.eventTypes["user-message"]).toBe(3);
  expect(facts.turns).toBe(3);
  expect(results.every((r) => r.ok)).toBe(true);
  expect(storedQueue(launched.dataDir, id)).toEqual([]);
  await screenshot(page, "queue-send-now-races-auto-send", "sent-once");
  evidence("queue-send-now-races-auto-send", { sendNowCalls: results.length, userMessages: await userTexts(page) });
});

test("send-busy-rpc", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const id = await threadId(page);
  // Straight to the server, past the renderer's own guard.
  const result = await rawRpc(page, "SendMessage", { threadId: id, text: "echo sneaky" });
  expect(result).toEqual({ ok: false, tag: "ThreadBusy" });
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  await expect(page.getByTestId("message-user")).toHaveCount(1);
  await expect(turns(page)).toHaveCount(1);
  const facts = threadFacts(launched.dataDir, id);
  expect(facts.eventTypes["user-message"]).toBe(1);
  expect(facts.turns).toBe(1);
  await screenshot(page, "send-busy-rpc", "rejected");
  await page.getByTestId("composer-stop").click();
  await expect(page.getByTestId("turn-interrupted")).toBeVisible({ timeout: INTERRUPT_TIMEOUT_MS });
  evidence("send-busy-rpc", {
    rpc: "SendMessage",
    result,
    persistedUserMessages: facts.eventTypes["user-message"],
    persistedTurns: facts.turns,
    renderedUserMessages: await page.getByTestId("message-user").count(),
  });
  await screenshot(page, "send-busy-rpc", "stopped");
});

/** The thread rows' ids, top to bottom. */
const sidebarOrder = (page: Page) =>
  page.getByTestId("thread-row").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-thread-id")));
const rowOf = (page: Page, id: string) => page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`);
/** Opens the row's "…" menu (hover reveals it) and picks `item`. */
async function threadMenu(page: Page, id: string, item: "pin" | "rename" | "delete"): Promise<void> {
  await rowOf(page, id).hover();
  await page.locator(`[data-testid="thread-menu"][data-thread-id="${id}"]`).click();
  await page.getByTestId(`thread-menu-${item}`).click();
}

test("pin-thread", async () => {
  const { page, launched } = await chatWithProject();
  await send(page, "echo older");
  await completed(page);
  const older = await threadId(page);
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("draft-thread")).toBeVisible();
  await send(page, "echo newer");
  await expect(page.getByTestId("thread-row")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const newer = await threadId(page);
  expect(await sidebarOrder(page)).toEqual([newer, older]);

  await threadMenu(page, older, "pin");
  // Recent holds its order while the pointer is on the list (no row jumps under it): move it away.
  await page.mouse.move(2, 2);
  await expect.poll(() => sidebarOrder(page), { timeout: UI_TIMEOUT_MS }).toEqual([older, newer]);
  await expect(rowOf(page, older)).toHaveAttribute("data-pinned", "true");
  // The section's heading carries the pin; a row has none of its own.
  await expect(page.getByTestId("sidebar-pinned").locator(`[data-thread-id="${older}"]`).first()).toBeVisible();
  await expect(page.getByTestId("sidebar-pinned-header").locator('[data-icon="pin"]')).toHaveCount(1);
  const pinDb = new DatabaseSync(join(launched.dataDir, "aftermath.db"), { readOnly: true });
  const pinnedAt = pinDb.prepare("SELECT pinned_at AS p, updated_at AS u FROM threads WHERE id = ?").get(older) as {
    p: string | null;
    u: string;
  };
  pinDb.close();
  expect(pinnedAt.p).not.toBeNull();
  await screenshot(page, "pin-thread", "pinned");

  // A pin survives a reload; the row's right-click opens the same menu, which unpins.
  await page.reload();
  await expect.poll(() => sidebarOrder(page), { timeout: UI_TIMEOUT_MS }).toEqual([older, newer]);
  await rowOf(page, older).click({ button: "right" });
  await expect(page.getByTestId("thread-menu-pin")).toHaveText("Unpin");
  await page.getByTestId("thread-menu-pin").click();
  await page.mouse.move(2, 2);
  await expect.poll(() => sidebarOrder(page), { timeout: UI_TIMEOUT_MS }).toEqual([newer, older]);
  await expect(page.getByTestId("sidebar-pinned")).toHaveCount(0);
  await screenshot(page, "pin-thread", "unpinned");
  evidence("pin-thread", { pinnedFirst: true, pinStored: true, survivesReload: true, unpinnedBack: true, updatedAtKept: pinnedAt.u });
});

test("delete-thread", async () => {
  const { page, launched } = await chatWithProject();
  await send(page, "echo keep");
  await completed(page);
  const kept = await threadId(page);
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("draft-thread")).toBeVisible();
  await send(page, "delete-slow doomed");
  await expect(page.getByTestId("thread-row")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  const doomed = await threadId(page);

  // While its turn runs, the delete is refused in the dialog and nothing goes.
  await threadMenu(page, doomed, "delete");
  await expect(page.getByTestId("thread-delete-dialog")).toBeVisible();
  await page.getByTestId("thread-delete-dialog-confirm").click();
  await expect(page.getByTestId("thread-delete-refused")).toContainText("A turn is running", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "delete-thread", "refused-running");
  await page.getByTestId("thread-delete-dialog-cancel").click();
  await completed(page);

  // Cancel keeps it; confirm deletes it, its open tab closes and its rows are gone.
  await threadMenu(page, doomed, "delete");
  await page.getByTestId("thread-delete-dialog-cancel").click();
  await expect(rowOf(page, doomed)).toHaveCount(1);
  await threadMenu(page, doomed, "delete");
  await screenshot(page, "delete-thread", "confirm");
  await page.getByTestId("thread-delete-dialog-confirm").click();
  await expect(rowOf(page, doomed)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("thread-delete-dialog")).toHaveCount(0);
  await expect(page.locator(`[data-panel-kind="thread"][data-thread-id="${doomed}"]`)).toHaveCount(0);
  expect(await sidebarOrder(page)).toEqual([kept]);
  const db = new DatabaseSync(join(launched.dataDir, "aftermath.db"), { readOnly: true });
  const left = (sql: string) => (db.prepare(sql).get(doomed) as { n: number }).n;
  const counts = {
    threads: left("SELECT COUNT(*) AS n FROM threads WHERE id = ?"),
    messages: left("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?"),
    search: left("SELECT COUNT(*) AS n FROM search_entries WHERE thread_id = ?"),
  };
  db.close();
  expect(counts).toEqual({ threads: 0, messages: 0, search: 0 });
  await screenshot(page, "delete-thread", "deleted");

  // The kept chat is untouched and still opens.
  await rowOf(page, kept).click();
  await expect(assistant(page)).toHaveText("You said: echo keep", { timeout: UI_TIMEOUT_MS });
  evidence("delete-thread", { refusedWhileRunning: true, cancelKeeps: true, deleted: counts, keptOpens: true });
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
  await expect(row.getByTestId("thread-row-title")).toHaveText("Renamed thread");
  await screenshot(page, "rename-thread", "renamed");
  await row.dblclick();
  await input.fill("");
  await input.press("Enter");
  await expect(input).toBeVisible();
  await screenshot(page, "rename-thread", "empty-rejected");
  await input.press("Escape");
  await page.reload();
  await expect(page.getByTestId("thread-row").getByTestId("thread-row-title")).toHaveText("Renamed thread", { timeout: UI_TIMEOUT_MS });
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
  const stored = threadFacts(dataDir, id).agentSessionId;
  expect(stored).toBeTruthy();

  const second = await chat({ dataDir });
  const { page } = second;
  await showSidebarTab(page, "projects");
  await expect(page.getByTestId("sidebar-project")).toHaveAttribute("data-project-name", repoName(path), { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("thread-row")).toBeVisible();
  await page.getByTestId("thread-row").click();
  await expect(page.getByText("You said: echo first")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "resume-after-restart", "history");
  await send(page, "resume");
  await expect(assistant(page)).toHaveText(`Session ${stored} resumed from ${stored}.`, {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  const rendered = (await assistant(page).textContent())?.trim() ?? "";
  const [, sessionId, resumedFrom] = RESUME_LINE.exec(rendered) ?? [];
  evidence("resume-after-restart", {
    threadId: id,
    storedSessionIdBeforeRelaunch: stored,
    renderedLine: rendered,
    sessionId,
    resumedFrom,
  });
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
  await exactlyOneInterruptedHang(page, INTERRUPTED_BY_RESTART);
  await expect(page.getByTestId("composer-input")).toBeEditable();
  await page.getByTestId("composer-input").fill("x");
  await expect(page.getByTestId("composer-send")).toBeEnabled();
  await page.getByTestId("composer-input").fill("");
  await page.waitForTimeout(NO_RESTART_WAIT_MS);
  const runningAfterWait = await page.getByTestId("turn-running").count();
  expect(runningAfterWait).toBe(0);
  // The server's log, not the app's output: its boot lines print before Playwright hands the pipes over.
  expect(second.serverLog(), "the relaunched server's log").toContain(RECOVERED_LOG);
  const recovered = threadFacts(dataDir, id);
  expect(recovered.terminalsPerTurn).toEqual([1]);
  await screenshot(page, "restart-mid-turn", "interrupted");
  await nextTurnWorks(page, "echo after", 2);
  const after = threadFacts(dataDir, id);
  expect(after.terminalsPerTurn).toEqual([1, 1]);
  evidence("restart-mid-turn", {
    threadId: id,
    recoveredLogLine: second.serverLog().split("\n").find((l) => l.includes(RECOVERED_LOG))?.trim(),
    interruptedText: (await page.getByTestId("turn-interrupted").textContent())?.trim(),
    turnRunningAfterWait: { waitMs: NO_RESTART_WAIT_MS, count: runningAfterWait },
    terminalsPerTurnAfterRecovery: recovered.terminalsPerTurn,
    terminalsPerTurnAfterNextTurn: after.terminalsPerTurn,
    renderedUserMessages: await page.getByTestId("message-user").count(),
  });
  await screenshot(page, "restart-mid-turn", "next-turn");
});

test("stream-survives-server-respawn", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const { launched, page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const id = await threadId(page);
  const pid = await serverPid(page);
  await screenshot(page, "stream-survives-server-respawn", "running");
  process.kill(pid);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await screenshot(page, "stream-survives-server-respawn", "disconnected");
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  await exactlyOneInterruptedHang(page, INTERRUPTED_BY_RESTART);
  const newPid = await serverPid(page);
  expect(newPid).not.toBe(pid);
  const recovered = threadFacts(launched.dataDir, id);
  expect(recovered.terminalsPerTurn).toEqual([1]);
  await screenshot(page, "stream-survives-server-respawn", "interrupted");
  await nextTurnWorks(page, "echo after", 2);
  const after = threadFacts(launched.dataDir, id);
  expect(after.terminalsPerTurn).toEqual([1, 1]);
  evidence("stream-survives-server-respawn", {
    killedServerPid: pid,
    respawnedServerPid: newPid,
    interruptedText: (await page.getByTestId("turn-interrupted").textContent())?.trim(),
    firstAssistantText: (await page.getByTestId("message-assistant").first().textContent())?.trim(),
    terminalsPerTurnAfterRecovery: recovered.terminalsPerTurn,
    terminalsPerTurnAfterNextTurn: after.terminalsPerTurn,
    persistedTextDeltasOfHangTurn: recovered.eventTypes["text-delta"],
  });
  await screenshot(page, "stream-survives-server-respawn", "next-turn");
});

test("restart-mid-approval", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const path = repo();
  const first = await chat({ dataDir });
  await addProject(first, path);
  await askMode(first.page);
  await send(first.page, "edit-inside");
  await expect(first.page.getByTestId("approval-approve")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const id = await threadId(first.page);
  await screenshot(first.page, "restart-mid-approval", "card");
  await first.app.close();

  const second = await chat({ dataDir });
  const { page } = second;
  await page.getByTestId("thread-row").click();
  await cancelledApproval(page);
  // The server's log, not the app's output: its boot lines print before Playwright hands the pipes over.
  expect(second.serverLog(), "the relaunched server's log").toContain(RECOVERED_LOG);
  const recovered = threadFacts(dataDir, id);
  expect(recovered.terminalsPerTurn).toEqual([1]);
  await screenshot(page, "restart-mid-approval", "cancelled");
  await nextTurnWorks(page, "echo ok", 2);
  const after = threadFacts(dataDir, id);
  expect(after.terminalsPerTurn).toEqual([1, 1]);
  evidence("restart-mid-approval", {
    threadId: id,
    decisionText: (await page.getByTestId("approval-decision").textContent())?.trim(),
    interruptedText: (await page.getByTestId("turn-interrupted").textContent())?.trim(),
    threadStatus: await page.getByTestId("thread-row").getAttribute("data-status"),
    persistedApprovalResolutions: recovered.approvalResolutions,
    terminalsPerTurnAfterRecovery: recovered.terminalsPerTurn,
    terminalsPerTurnAfterNextTurn: after.terminalsPerTurn,
  });
  await screenshot(page, "restart-mid-approval", "next-turn");
});

test("respawn-mid-approval", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const { launched, page } = await chatWithProject();
  await askMode(page);
  await send(page, "edit-inside");
  await expect(page.getByTestId("approval-approve")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const id = await threadId(page);
  const pid = await serverPid(page);
  await screenshot(page, "respawn-mid-approval", "card");
  process.kill(pid);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  await cancelledApproval(page);
  const recovered = threadFacts(launched.dataDir, id);
  expect(recovered.terminalsPerTurn).toEqual([1]);
  await screenshot(page, "respawn-mid-approval", "cancelled");
  await nextTurnWorks(page, "echo ok", 2);
  const after = threadFacts(launched.dataDir, id);
  expect(after.terminalsPerTurn).toEqual([1, 1]);
  evidence("respawn-mid-approval", {
    killedServerPid: pid,
    decisionText: (await page.getByTestId("approval-decision").textContent())?.trim(),
    interruptedText: (await page.getByTestId("turn-interrupted").textContent())?.trim(),
    threadStatus: await page.getByTestId("thread-row").getAttribute("data-status"),
    persistedApprovalResolutions: recovered.approvalResolutions,
    terminalsPerTurnAfterRecovery: recovered.terminalsPerTurn,
    terminalsPerTurnAfterNextTurn: after.terminalsPerTurn,
  });
  await screenshot(page, "respawn-mid-approval", "next-turn");
});

test("project-folder-missing", async () => {
  const { page, repo: path } = await chatWithProject();
  const stored = realPath(path);
  rmSync(path, { recursive: true, force: true });
  await send(page, "echo x");
  await expect(page.getByTestId("turn-error")).toHaveText(`${SESSION_ERROR}Project folder not found: ${stored}`, {
    timeout: UI_TIMEOUT_MS,
  });
  await screenshot(page, "project-folder-missing", "failed");
});

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("stale-resume-session", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "echo first");
  await expect(assistant(page)).toHaveText("You said: echo first", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const id = await threadId(page);
  const stale = threadFacts(launched.dataDir, id).agentSessionId;
  expect(stale).toBeTruthy();
  // The agent no longer has `stale` (a pruned transcript): the turn must not fail for good.
  await send(page, "stale-resume");
  const notice = lastTurn(page).getByTestId("turn-notice");
  await expect(notice).toHaveText(FRESH_SESSION_NOTICE, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const freshLine = new RegExp(`^${escapeRegExp(FRESH_SESSION_NOTICE)}Session (\\S+) resumed from none\\.$`);
  await expect(assistant(page)).toHaveText(freshLine);
  const rendered = (await assistant(page).textContent())?.trim() ?? "";
  const fresh = freshLine.exec(rendered)?.[1];
  expect(fresh).toBeTruthy();
  expect(fresh).not.toBe(stale);
  await expect(page.getByTestId("turn-error")).toHaveCount(0);
  await expect(page.getByTestId("turn-notice")).toHaveCount(1);
  const retried = threadFacts(launched.dataDir, id);
  expect(retried.agentSessionId).toBe(fresh);
  expect(retried.terminalsPerTurn).toEqual([1, 1]);
  expect(retried.eventTypes["notice"]).toBe(1);
  expect(retried.eventTypes["turn-failed"]).toBeUndefined();
  // Exactly one retry: no loop.
  expect(launched.output().split(FRESH_SESSION_LOG).length - 1).toBe(1);
  const noticeText = (await notice.textContent())?.trim();
  await screenshot(page, "stale-resume-session", "fresh-session");
  // The next turn resumes the fresh session, with no second notice.
  await send(page, "resume");
  await expect(assistant(page)).toHaveText(`Session ${fresh} resumed from ${fresh}.`, {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  await expect(page.getByTestId("turn-notice")).toHaveCount(1);
  const after = threadFacts(launched.dataDir, id);
  expect(after.terminalsPerTurn).toEqual([1, 1, 1]);
  expect(after.agentSessionId).toBe(fresh);
  evidence("stale-resume-session", {
    threadId: id,
    staleSessionId: stale,
    noticeText,
    freshSessionId: fresh,
    storedAfterRetry: retried.agentSessionId,
    retriesLogged: launched.output().split(FRESH_SESSION_LOG).length - 1,
    terminalsPerTurnAfterRetry: retried.terminalsPerTurn,
    persistedNotices: retried.eventTypes["notice"],
    nextTurnLine: (await assistant(page).textContent())?.trim(),
    terminalsPerTurnAfterNextTurn: after.terminalsPerTurn,
  });
  await screenshot(page, "stale-resume-session", "next-turn-resumes-fresh");
});

test("create-thread-rejects-unknown-model", async () => {
  const { page, repo: path } = await chatWithProject();
  const added = await rawRpc(page, "AddProject", { path });
  expect(added.ok).toBe(true);
  const projectId = (added as { ok: true; value: { id: string } }).value.id;
  const thread = (model: string) => ({
    projectId,
    agent: "claude",
    model,
    permissionMode: "auto",
    title: `model ${model}`,
  });
  const bogus = await rawRpc(page, "CreateThread", thread("gpt-bogus"));
  expect(bogus).toEqual({ ok: false, tag: "NotFound" });
  const valid = await rawRpc(page, "CreateThread", thread("haiku"));
  expect(valid.ok).toBe(true);
  // Only the valid thread exists.
  await expect(page.getByTestId("thread-row")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("thread-row").getByTestId("thread-row-title")).toHaveText("model haiku");
  await screenshot(page, "create-thread-rejects-unknown-model", "only-valid-thread");
  evidence("create-thread-rejects-unknown-model", {
    unknownModel: { model: "gpt-bogus", result: bogus },
    knownModel: { model: "haiku", ok: valid.ok },
    threadRows: await page.getByTestId("thread-row").count(),
  });
});

test("settings-keep-sidebar-order", async () => {
  const { page } = await chatWithProject();
  await send(page, "echo older");
  await completed(page);
  const older = await threadId(page);
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("draft-thread")).toBeVisible();
  await send(page, "echo newer");
  await expect(page.getByTestId("thread-row")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const order = () =>
    page.getByTestId("thread-row").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-thread-id")));
  const before = await order();
  expect(before[1]).toBe(older);
  // A mode toggle and a rename of the older thread must not move it to the top.
  await page.locator(`[data-testid="thread-row"][data-thread-id="${older}"]`).click();
  await expect(assistant(page)).toHaveText("You said: echo older", { timeout: UI_TIMEOUT_MS });
  await askMode(page);
  await expect(page.getByTestId("permission-toggle")).toHaveText("Ask");
  const olderRow = page.locator(`[data-testid="thread-row"][data-thread-id="${older}"]`);
  await olderRow.dblclick();
  await page.getByTestId("thread-rename-input").fill("Older renamed");
  await page.getByTestId("thread-rename-input").press("Enter");
  await expect(olderRow.getByTestId("thread-row-title")).toHaveText("Older renamed");
  await page.reload();
  await expect(page.getByTestId("thread-row")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  const afterSettings = await order();
  expect(afterSettings).toEqual(before);
  await screenshot(page, "settings-keep-sidebar-order", "order-kept");
  // A new turn is activity: now the older thread does move up.
  await olderRow.click();
  await send(page, "echo again");
  await completed(page);
  await expect.poll(order, { timeout: UI_TIMEOUT_MS }).toEqual([before[1], before[0]]);
  evidence("settings-keep-sidebar-order", {
    orderBefore: before,
    orderAfterModeToggleAndRename: afterSettings,
    orderAfterNewTurn: await order(),
  });
  await screenshot(page, "settings-keep-sidebar-order", "activity-reorders");
});

test("add-project-subfolder-resolves-root", async () => {
  const launched = await chat();
  const { app, page } = launched;
  const path = repo();
  const sub = join(path, "src");
  await stubFolderDialog(app, sub);
  await page.getByTestId("add-project").click();
  // The project is the repo root, not the picked subfolder.
  await showSidebarTab(page, "projects");
  await expect(page.getByTestId("sidebar-project")).toHaveAttribute("data-project-name", repoName(path), { timeout: UI_TIMEOUT_MS });
  const viaSub = await rawRpc(page, "AddProject", { path: sub });
  const viaRoot = await rawRpc(page, "AddProject", { path });
  const stored = (r: typeof viaSub) => (r.ok ? (r.value as { id: string; path: string }) : null);
  expect(stored(viaSub)?.path).toBe(realPath(path));
  expect(stored(viaRoot)?.id).toBe(stored(viaSub)?.id);
  await showSidebarTab(page, "projects");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(1);
  await screenshot(page, "add-project-subfolder-resolves-root", "root-project");
  evidence("add-project-subfolder-resolves-root", {
    picked: "<repo>/src",
    storedPathIsRepoRoot: stored(viaSub)?.path === realPath(path),
    sameProjectAsRoot: stored(viaRoot)?.id === stored(viaSub)?.id,
    projectRows: await page.getByTestId("sidebar-project").count(),
  });
});

test("markdown-link-opens-externally", async () => {
  const { launched, page } = await chatWithProject();
  // Record instead of opening the OS browser.
  await launched.app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as unknown as { __opened: string[] }).__opened = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
    }) as never;
  });
  const opened = () =>
    launched.app.evaluate(() => [...(globalThis as unknown as { __opened: string[] }).__opened]);
  await send(page, "link");
  await completed(page);
  const links = assistant(page).locator('[data-streamdown="link"]');
  // The https link and the mailto link.
  await expect(links).toHaveCount(2);
  const linkCount = await links.count();
  await links.first().click();
  await page.getByRole("button", { name: "Open link", exact: true }).click();
  await expect.poll(opened, { timeout: UI_TIMEOUT_MS }).toEqual([EXTERNAL_LINK]);
  await screenshot(page, "markdown-link-opens-externally", "opened");
  // A non-web scheme is never handed to the OS.
  await links.nth(1).click();
  await page.getByRole("button", { name: "Open link", exact: true }).click();
  await page.waitForTimeout(NO_SECOND_TURN_WAIT_MS);
  expect(await opened()).toEqual([EXTERNAL_LINK]);
  expect(launched.app.windows()).toHaveLength(1);
  evidence("markdown-link-opens-externally", {
    renderedLinks: linkCount,
    openedExternally: await opened(),
    mailLinkOpened: (await opened()).includes(MAIL_LINK),
    appWindows: launched.app.windows().length,
  });
});

/** Every live process below `pid` (zombies excluded), from one `ps` snapshot. */
function descendantsOf(pid: number): number[] {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number));
  const found: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const [child, ppid] of rows) {
      if (ppid === parent && child !== undefined) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

/** Each pid's parent, state and command, for a failure message. */
function processLines(pids: number[]): string {
  if (pids.length === 0) return "";
  try {
    return execFileSync("ps", ["-o", "pid=,ppid=,stat=,command=", "-p", pids.join(",")], { encoding: "utf8" });
  } catch {
    return "(ps found none)";
  }
}

function alive(pid: number): boolean {
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return stat !== "" && !stat.startsWith("Z");
  } catch {
    return false; // ps exits 1 when the pid is gone
  }
}

test("server-sigkill-mid-turn", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const { launched, page } = await chatWithProject();
  await send(page, "hang");
  await expect(page.getByText(WORKING)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const id = await threadId(page);
  const pid = await serverPid(page);
  const children = descendantsOf(pid);
  await screenshot(page, "server-sigkill-mid-turn", "running");
  // A hard death: no shutdown path runs, nothing is aborted.
  process.kill(pid, "SIGKILL");
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  await exactlyOneInterruptedHang(page, INTERRUPTED_BY_RESTART);
  const newPid = await serverPid(page);
  expect(newPid).not.toBe(pid);
  const lingering = [pid, ...children].filter(alive);
  expect(lingering, `server ${pid} (now ${newPid}); still alive:\n${processLines(lingering)}`).toEqual([]);
  const recovered = threadFacts(launched.dataDir, id);
  expect(recovered.terminalsPerTurn).toEqual([1]);
  await screenshot(page, "server-sigkill-mid-turn", "recovered");
  await nextTurnWorks(page, "echo after", 2);
  evidence("server-sigkill-mid-turn", {
    killedServerPid: pid,
    signal: "SIGKILL",
    serverChildrenBeforeKill: children,
    lingeringAfterKill: lingering,
    respawnedServerPid: newPid,
    interruptedText: (await page.getByTestId("turn-interrupted").textContent())?.trim(),
    terminalsPerTurnAfterRecovery: recovered.terminalsPerTurn,
    terminalsPerTurnAfterNextTurn: threadFacts(launched.dataDir, id).terminalsPerTurn,
  });
  await screenshot(page, "server-sigkill-mid-turn", "next-turn");
});

/** A `docker` that never answers (as one whose daemon hangs does): `exec`, so the probe's pid is the sleep's. */
const HANGING_PROBE_ARG = "61.656";
const PROBE_SWEEP_LOG = /\[server\] probe sweep killed (\d+) recorded leftover/;

/*
 * AFT-656: a SIGKILLed server ends none of its machine-capability probes (`docker info`, `<pm>
 * --version`…); the server that replaces it ends what is still running before it answers. The
 * fake `docker` hangs, so it is surely still running at the kill.
 */
test("server-sigkill-sweeps-probe-commands", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const bin = mkdtempSync(join(tmpdir(), "aftermath-e2e-probe-bin-"));
  tempDirs.push(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nexec sleep ${HANGING_PROBE_ARG}\n`, { mode: 0o755 });
  // The launcher's own PATH dirs keep their place ahead of the login shell's (mergeChildPath).
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, PATH: `${bin}:${process.env.PATH ?? ""}` });
  apps.push(launched);
  const { page } = launched;
  const pid = await serverPid(page);
  // This Mac's capabilities, as Settings › Machines asks for them: the probe runs the fake docker.
  void rawRpc(page, "GetHostCapabilities", {}).catch(() => undefined);
  const hangingProbe = async (): Promise<number | undefined> =>
    descendantsOf(pid).find((child) => processLines([child]).includes(`sleep ${HANGING_PROBE_ARG}`));
  await expect.poll(hangingProbe, { timeout: UI_TIMEOUT_MS, message: "the probe's docker is running under the server" }).toBeDefined();
  const probe = (await hangingProbe())!;
  const pidFile = join(launched.dataDir, "probe-pids");
  await expect.poll(() => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : ""), { timeout: UI_TIMEOUT_MS, message: "the probe is recorded" }).toContain(`"pid":${probe}`);

  process.kill(pid, "SIGKILL");
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  const newPid = await serverPid(page);
  expect(newPid).not.toBe(pid);
  expect(alive(probe), `the dead server's probe is still running:\n${processLines([probe])}`).toBe(false);
  const swept = Number(PROBE_SWEEP_LOG.exec(launched.serverLog())?.[1] ?? 0);
  expect(swept, "the respawned server says it ended the probe").toBeGreaterThanOrEqual(1);
  await screenshot(page, "server-sigkill-sweeps-probe-commands", "respawned");
  evidence("server-sigkill-sweeps-probe-commands", {
    killedServerPid: pid,
    respawnedServerPid: newPid,
    probePid: probe,
    probeAliveAfterRespawn: alive(probe),
    sweepLogLine: launched.serverLog().split("\n").find((l) => PROBE_SWEEP_LOG.test(l))?.trim(),
  });
});

/*
 * The live spec's two draft-composer steps, proven free against the scripted agent: the "Haiku"
 * option click and the Ask toggle, and that both reach the stored thread.
 */
test("model-picker-offers-cheapest", async () => {
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  await pickCheapestModel(page);
  await setAskMode(page);
  await screenshot(page, "model-picker-offers-cheapest", "picked");
  await nextTurnWorks(page, "echo cheapest", 1);
  const db = new DatabaseSync(join(launched.dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT model, permission_mode AS mode FROM threads").all() as { model: string; mode: string }[];
    evidence("model-picker-offers-cheapest", { threads: rows });
    expect(rows).toEqual([{ model: CHEAPEST_MODEL_ID, mode: "ask" }]);
  } finally {
    db.close();
  }
});

/*
 * The live spec's approval guard, proven free on the scripted agent (same code, same page-side
 * check-and-click): in Ask mode the exact Bash command is approved once; a second matching card, a
 * different command and an outside-the-project write are denied and recorded.
 */
const GUARD_COMMAND = "ls";
/** The renderer is kept busy this long, so a watcher call issued meanwhile is still in flight at the kill. */
const PAGE_BUSY_MS = 6_000;
/** Logged by the busy script before it blocks the page. */
const BUSY_START = "busy-start";
/** Watcher intervals waited after the page is busy: by then the watcher has issued a call that waits on it. */
const WATCHER_IN_FLIGHT_POLLS = 2;
test("approval-guard-approves-exact-once", async () => {
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  await setAskMode(page);
  const guard = guardApprovals(page, GUARD_COMMAND);
  const runTurn = async (fixture: string, n: number) => {
    await send(page, fixture);
    await expect(turns(page)).toHaveCount(n, { timeout: UI_TIMEOUT_MS });
    await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  };
  try {
    await runTurn("card-ask", 1);
    const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
    const first = judgeGuardedBash(guard.peek(), bashCommandsOf(launched.dataDir, threadId), GUARD_COMMAND);
    expect(first).toMatchObject({ path: "approved-card", approved: 1, denied: [], errors: [], violations: [] });
    await openSteps(page);
    await expect(page.getByTestId("tool-row").first()).toHaveAttribute("data-state", "done");
    await screenshot(page, "approval-guard-approves-exact-once", "approved");
    await runTurn("card-ask", 2); // a second card for the same command: denied
    await runTurn("guard-other", 3); // another command: denied
    await runTurn("write-outside", 4); // outside the project: denied
    const verdict = guard();
    evidence("approval-guard-approves-exact-once", { first, verdict });
    expect(verdict.errors).toEqual([]);
    expect(verdict.approved).toBe(1);
    expect(verdict.denied).toHaveLength(3);
    expect(verdict.denied[0]).toContain("`ls`");
    expect(verdict.denied[1]).toContain("echo other");
    expect(verdict.denied[2]).toContain(OUTSIDE_PREFIX.trim());
    expect(judgeGuardedBash(verdict, bashCommandsOf(launched.dataDir, threadId), GUARD_COMMAND).violations).toContain(
      "an unexpected approval card was denied",
    );
    await openSteps(page);
    await expect(page.getByTestId("approval-decision")).toHaveText(["Approved", "Denied", "Denied", "Denied"]);
    await screenshot(page, "approval-guard-approves-exact-once", "denied");
  } finally {
    guard();
  }
});

/** No card at all (an owner allow rule, or Auto mode): the judge accepts it only with that one Bash call stored. */
test("approval-guard-no-card-path", async () => {
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  const guard = guardApprovals(page, GUARD_COMMAND);
  try {
    await send(page, "card-ask");
    await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
    const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
    const verdict = guard();
    const facts = judgeGuardedBash(verdict, bashCommandsOf(launched.dataDir, threadId), GUARD_COMMAND);
    evidence("approval-guard-no-card-path", { facts });
    expect(facts).toMatchObject({ path: "no-card", approved: 0, denied: [], violations: [], bashCommands: [GUARD_COMMAND] });
    // Zero cards but the wrong command ran: not accepted.
    expect(judgeGuardedBash(verdict, ["ls", "rm x"], GUARD_COMMAND).violations).not.toEqual([]);
    expect(judgeGuardedBash(verdict, [], GUARD_COMMAND).violations).not.toEqual([]);
    await screenshot(page, "approval-guard-no-card-path", "ran");
  } finally {
    guard();
  }
});

/**
 * One approved `ls` turn under a running watcher, then the renderer is kept busy so the watcher's
 * next page call is in flight (not yet answered) when the app is killed.
 */
async function guardedTurnThenBusyPage() {
  const launched = await launchChat();
  apps.push(launched);
  const { page, app } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  await setAskMode(page);
  const guard = guardApprovals(page, GUARD_COMMAND);
  await send(page, "card-ask");
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
  const busyStarted = page.waitForEvent("console", { predicate: (m) => m.text() === BUSY_START, timeout: UI_TIMEOUT_MS });
  void page
    .evaluate(
      ({ ms, marker }) => {
        console.log(marker);
        const end = Date.now() + ms;
        while (Date.now() < end) {
          // keep the renderer busy
        }
      },
      { ms: PAGE_BUSY_MS, marker: BUSY_START },
    )
    .catch(() => undefined);
  // The page is busy from here; two watcher intervals later the watcher's next call waits on it.
  await busyStarted;
  await new Promise((r) => setTimeout(r, WATCHER_IN_FLIGHT_POLLS * GUARD_POLL_MS));
  return { launched, main: app.process(), guard, threadId };
}

/*
 * The kill order of `live-hard-kill-no-orphan`, through the SAME helper (`stopGuardThenKill`): the
 * watcher is stopped and its verdict taken BEFORE the SIGKILL, so the call in flight that dies
 * with the page is never counted. Killing first, or dropping the watcher's `stopped` check, records
 * that call as an error here (the control below proves such a call is recorded when not stopped).
 */
test("approval-guard-stops-before-kill", async () => {
  const { launched, main, guard, threadId } = await guardedTurnThenBusyPage();
  const { verdict } = await stopGuardThenKill(guard, main);
  const facts = judgeGuardedBash(verdict, bashCommandsOf(launched.dataDir, threadId), GUARD_COMMAND);
  evidence("approval-guard-stops-before-kill", { facts });
  expect(facts).toMatchObject({ path: "approved-card", approved: 1, denied: [], errors: [], violations: [] });
});

/* The control: the same kill with the watcher left running records the dead page as an error. */
test("approval-guard-kill-unstopped-records-error", async () => {
  const { launched, main, guard, threadId } = await guardedTurnThenBusyPage();
  await killAndSettle(main);
  const peeked = guard.peek();
  guard();
  const facts = judgeGuardedBash(peeked, bashCommandsOf(launched.dataDir, threadId), GUARD_COMMAND);
  evidence("approval-guard-kill-unstopped-records-error", { facts });
  expect(peeked.approved).toBe(1);
  expect(peeked.errors.length).toBeGreaterThan(0);
  expect(facts.violations).toContain("the approval watcher failed");
});

/*
 * The "no outside-the-project reason" clause on its own: a card that is a Bash card with exactly
 * the expected summary, but carries the outside-cwd reason line, must be denied. The scripted
 * agent cannot flag a Bash card as outside (only the SDK's `blockedPath` does), so the fixture is
 * the outerHTML of a REAL card rendered in this same run (`card-ask`, pending), cloned into the
 * page with only the reason line added (and "Approve always" removed, as the real outside card
 * does). The guard's real page-side code decides; a clone without the reason is approved.
 */
test("approval-guard-denies-bash-with-outside-reason", async () => {
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  await setAskMode(page);
  // A real pending card, captured before any watcher runs, then answered by hand.
  await send(page, "card-ask");
  const real = page.getByTestId("approval-card").first();
  await expect(real.getByTestId("approval-approve")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const captured = await real.evaluate((el) => ({
    html: el.outerHTML,
    children: [
      el.querySelector('[data-testid="approval-title"]')?.getAttribute("data-tool") ?? "",
      (el.querySelector('[data-testid="approval-summary"]')?.textContent ?? "").trim(),
    ],
    hasReason: el.querySelector('[data-testid="approval-reason"]') !== null,
  }));
  expect(captured.children[0]).toBe("Bash");
  expect(captured.children[1]).toBe(`Run \`${GUARD_COMMAND}\``);
  expect(captured.hasReason).toBe(false);
  await real.getByTestId("approval-deny").click();
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });

  const guard = guardApprovals(page, GUARD_COMMAND);
  const inject = (withReason: boolean) =>
    page.evaluate(
      ({ html, reasonText }) => {
        const tpl = document.createElement("template");
        tpl.innerHTML = html.trim();
        const card = tpl.content.firstElementChild as HTMLElement;
        card.setAttribute("data-injected", "true");
        if (reasonText !== null) {
          // A reason line like the card's own, right after the summary.
          const reason = document.createElement("div");
          reason.setAttribute("data-testid", "approval-reason");
          reason.textContent = reasonText;
          card.querySelector('[data-testid="approval-summary"]')!.after(reason);
          card.querySelector('[data-testid="approval-approve-always"]')?.remove();
        }
        for (const id of ["approval-approve", "approval-approve-always", "approval-deny"]) {
          card.querySelector(`[data-testid="${id}"]`)?.addEventListener("click", () => card.setAttribute("data-clicked", id));
        }
        document.body.append(card);
        return new Promise<string>((resolve) => {
          const t = setInterval(() => {
            const c = card.getAttribute("data-clicked");
            if (c !== null) {
              clearInterval(t);
              resolve(c);
            }
          }, 20);
        });
      },
      { html: captured.html, reasonText: withReason ? `${OUTSIDE_PREFIX}/tmp/elsewhere` : null },
    );
  try {
    expect(await inject(true)).toBe("approval-deny");
    expect(await inject(false)).toBe("approval-approve");
  } finally {
    const verdict = guard();
    evidence("approval-guard-denies-bash-with-outside-reason", { captured: captured.children, verdict });
    expect(verdict.errors).toEqual([]);
    expect(verdict.approved).toBe(1);
    expect(verdict.denied).toHaveLength(1);
    expect(verdict.denied[0]).toContain(OUTSIDE_PREFIX.trim());
  }
});

/*
 * Phase 9 (Task 10): `guardApprovals(..., { allowOutside: true })`, proven free with the same
 * real-card clone as above. The strict guard denies an outside-reason clone of the exact command;
 * the widened guard still denies another command, approves the exact one once, and denies it after.
 */
test("approval-guard-allow-outside-exact-once", async () => {
  const launched = await chat();
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  await setAskMode(page);
  await send(page, "card-ask");
  const real = page.getByTestId("approval-card").first();
  await expect(real.getByTestId("approval-approve")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const html = await real.evaluate((el) => el.outerHTML);
  await real.getByTestId("approval-deny").click();
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  /** A clone with the outside reason line; `summary` replaces the "Run `…`" line when given. */
  const inject = (summary: string | null) =>
    page.evaluate(
      ({ html, reasonText, summary }) => {
        const tpl = document.createElement("template");
        tpl.innerHTML = html.trim();
        const card = tpl.content.firstElementChild as HTMLElement;
        card.setAttribute("data-injected", "true");
        const summaryLine = card.querySelector('[data-testid="approval-summary"]')!;
        if (summary !== null) summaryLine.textContent = summary;
        const reason = document.createElement("div");
        reason.setAttribute("data-testid", "approval-reason");
        reason.textContent = reasonText;
        summaryLine.after(reason);
        card.querySelector('[data-testid="approval-approve-always"]')?.remove();
        for (const id of ["approval-approve", "approval-deny"]) {
          card.querySelector(`[data-testid="${id}"]`)?.addEventListener("click", () => card.setAttribute("data-clicked", id));
        }
        document.body.append(card);
        return new Promise<string>((resolve) => {
          const t = setInterval(() => {
            const c = card.getAttribute("data-clicked");
            if (c !== null) {
              clearInterval(t);
              resolve(c);
            }
          }, 20);
        });
      },
      { html, reasonText: `${OUTSIDE_REASON}: /elsewhere/escape.txt`, summary },
    );
  const strict = guardApprovals(page, GUARD_COMMAND);
  const strictDecision = await inject(null);
  const strictVerdict = strict();
  const wide = guardApprovals(page, GUARD_COMMAND, { allowOutside: true });
  const decisions: string[] = [];
  try {
    decisions.push(await inject("Run `echo other`")); // another command: still denied
    decisions.push(await inject(null)); // the exact command with the outside reason: approved
    decisions.push(await inject(null)); // only once
  } finally {
    const verdict = wide();
    evidence("approval-guard-allow-outside-exact-once", { strictDecision, strictVerdict, decisions, verdict });
    await screenshot(page, "approval-guard-allow-outside-exact-once", "decided");
    expect(strictDecision).toBe("approval-deny");
    expect(strictVerdict).toMatchObject({ approved: 0, errors: [] });
    expect(decisions).toEqual(["approval-deny", "approval-approve", "approval-deny"]);
    expect(verdict.errors).toEqual([]);
    expect(verdict.approved).toBe(1);
    expect(verdict.denied).toHaveLength(2);
  }
});

/**
 * The server's macOS temp roots, read as text (e2e never imports server source): the `darwin`
 * branch of `tempWriteDirsFor(platform, osTemp)`, which `TEMP_WRITE_DIRS` is built from with
 * `tmpdir()` (Cloud 1 split the list per platform; this suite runs on macOS).
 */
const POLICY_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/server/src/sandbox/policy.ts");
const TEMP_WRITE_DIRS_FOR = /export const tempWriteDirsFor = \(platform: NodeJS\.Platform, osTemp: string\)[^=]*=>\s*platform === "darwin" \? \[([^\]]*)\]/;
const TEMP_WRITE_DIRS_FROM_TMPDIR = /export const TEMP_WRITE_DIRS[^=]*= tempWriteDirsFor\(process\.platform, tmpdir\(\)\);/;

/** `osTemp` (the OS temp dir) and string literals only: anything else in the list fails the pin. */
function policyTempRoots(): string[] {
  const source = readFileSync(POLICY_SOURCE, "utf8");
  const match = TEMP_WRITE_DIRS_FOR.exec(source);
  if (match === null || !TEMP_WRITE_DIRS_FROM_TMPDIR.test(source)) throw new Error("TEMP_WRITE_DIRS not found in policy.ts");
  return match[1]!.split(",").map((part) => {
    const item = part.trim();
    if (item === "osTemp") return tmpdir();
    const literal = /^"([^"]*)"$/.exec(item);
    if (literal === null) throw new Error(`TEMP_WRITE_DIRS holds an entry the pin cannot read: ${item}`);
    return literal[1]!;
  });
}

/*
 * Phase 9 (Task 10): the live spec's HOME, proven free on scratch dirs (never the owner's home).
 * The root sits under `LIVE_HOMES_ROOT`, outside both sandbox temp roots, whose list is pinned
 * equal to the server's `TEMP_WRITE_DIRS` (review M2). The links name the source, the second
 * account dir is empty and 0700, and cleanup (twice) never follows a link: a dir symlink planted
 * in `accounts/second` and a home link replaced by a real file leave every target intact (M3).
 */
test("live-home-shape", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-e2e-livehome-"));
  tempDirs.push(scratch);
  const source = join(scratch, "source");
  mkdirSync(join(source, ".claude"), { recursive: true });
  writeFileSync(join(source, ".claude", "keep.txt"), "keep");
  writeFileSync(join(source, ".claude.json"), "{}");
  const linkedTarget = join(scratch, "linked-target");
  mkdirSync(linkedTarget);
  writeFileSync(join(linkedTarget, "keep.txt"), "keep");

  const policyRoots = policyTempRoots();
  expect([...LIVE_SANDBOX_TEMP_ROOTS]).toEqual(policyRoots);

  const plain = makeLiveHome(source);
  const plainHadSecond = plain.secondAccountDir !== undefined;
  plain.cleanup();

  const h = makeLiveHome(source, { extraAccountDir: true });
  const realRoot = realpathSync(h.root);
  const underLiveHomes = realRoot.startsWith(`${realpathSync(LIVE_HOMES_ROOT)}/`);
  const underTempRoot = LIVE_SANDBOX_TEMP_ROOTS.some((r) => existsSync(r) && realRoot.startsWith(`${realpathSync(r)}/`));
  const links = LIVE_LINKED_NAMES.map((name) => ({
    name,
    isLink: lstatSync(join(h.home, name)).isSymbolicLink(),
    namesSource: readlinkSync(join(h.home, name)) === join(source, name),
  }));
  const second = h.secondAccountDir!;
  const secondFacts = {
    rel: second === join(h.root, LIVE_SECOND_ACCOUNT_REL),
    empty: readdirSync(second).length === 0,
    mode: (statSync(second).mode & 0o777).toString(8),
  };
  // M3: a dir symlink inside the account dir, and a home link replaced by a real file.
  symlinkSync(linkedTarget, join(second, "agents"));
  unlinkSync(join(h.home, ".claude.json"));
  writeFileSync(join(h.home, ".claude.json"), "replaced");
  h.cleanup();
  h.cleanup(); // twice is safe
  const after = {
    rootGone: !existsSync(h.root),
    plainRootGone: !existsSync(plain.root),
    linkedTargetKept: readFileSync(join(linkedTarget, "keep.txt"), "utf8") === "keep",
    sourceClaudeKept: readFileSync(join(source, ".claude", "keep.txt"), "utf8") === "keep",
    sourceClaudeJsonKept: readFileSync(join(source, ".claude.json"), "utf8") === "{}",
  };
  evidence("live-home-shape", {
    policyTempRootsCount: policyRoots.length,
    tempRootsPinned: true,
    plainHadSecond,
    underLiveHomes,
    underTempRoot,
    links,
    second: secondFacts,
    after,
  });
  expect(plainHadSecond).toBe(false);
  expect(underLiveHomes).toBe(true);
  expect(underTempRoot).toBe(false);
  expect(links.every((l) => l.isLink && l.namesSource)).toBe(true);
  expect(secondFacts).toEqual({ rel: true, empty: true, mode: "700" });
  expect(after).toEqual({ rootGone: true, plainRootGone: true, linkedTargetKept: true, sourceClaudeKept: true, sourceClaudeJsonKept: true });
});

// A running turn is one live line, not a list of commands: what was done opens from it, and what the
// agent made stays on show, under a task of its own list too.
test("running-turn-is-one-line", async () => {
  const { page } = await chatWithProject();
  await send(page, "commands");
  await expect(page.getByTestId("turn-running")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("tool-row")).toHaveCount(0);
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("tool-row")).toHaveCount(0);
  await expect(assistant(page)).not.toContainText("ls -d");

  await send(page, "one-line");
  const turn = lastTurn(page);
  await expect(turn.getByTestId("turn-task").first()).toContainText("Waiting a moment", { timeout: UI_TIMEOUT_MS });
  await expect(turn.getByTestId("tool-row")).toHaveCount(0);
  await expect(turn).not.toContainText("sleep 5");
  await expect(turn.getByTestId("html-render-open")).toHaveCount(2);
  await screenshot(page, "running-turn-is-one-line", "task");
  await turn.getByTestId("turn-task-toggle").click();
  await expect(turn.getByTestId("tool-row").first()).toContainText("Wrote second.html");
  await screenshot(page, "running-turn-is-one-line", "task-open");
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  await expect(turn.getByTestId("html-render-open")).toHaveCount(2);
  await expect(turn).toContainText("Both pages are there.");
  await screenshot(page, "running-turn-is-one-line", "done");
});
