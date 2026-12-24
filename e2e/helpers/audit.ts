import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { card, cardDetail, dragCard, drawerTab, readyBoard, rpcMove } from "./board";
import { closeBoardSettings, openBoardSettings } from "./board-settings";
import { SECOND_ACCOUNT, type DemoSeed } from "./demo-seed";
import { showMcpShare } from "./mcp-share";
import { rawRpc } from "./observe";
import { showSidebarTab } from "./sidebar-tab";
import { collectPageErrors, createThread, draftPanel, sendRpc, sleep, startAnimationRecorder, stopAnimationRecorder, TURN_RAIL_MIN_PANEL_PX, UI_MS, waitTurnEnd, type PageErrors } from "./phase10";
import { openSpotlight, typeQuery } from "./spotlight";
import { hoverTick, scrollRailTo, tickOf } from "./turn-rail";
import { createWorktreeChatRpc, worktreeOfThread } from "./worktree-chat";
import { repoRoot } from "./target";
import { applyTheme, closeGallery, DS_THEMES, openGallery } from "./design-system";
import { expectAgentLogos, scrollSettingsToTop } from "./agent-logos";
import { openEndedSteps } from "./steps";

/*
 * Phase 10's UI/UX audit (spec R13): the viewports, the screens (each reached from the demo seed),
 * the heuristic rules, the manual-finding vocabulary and `runAudit`.
 *
 * A screen is audited with reduced motion emulated (so `motion-reduced` can judge it and the PNGs
 * are stable). `beginScreen` starts the per-screen collectors (console/CSP, layout shift,
 * animations) before the screen is reached; `runAudit` then runs every rule and returns the
 * findings. Finding ids are `sha1(rule|screen|viewport|selector)`: stable across runs.
 */

export const AUDIT_VIEWPORTS = [
  { name: "compact", width: 1024, height: 680 },
  { name: "default", width: 1440, height: 900 },
  { name: "wide", width: 1920, height: 1200 },
] as const;
export type AuditViewport = (typeof AUDIT_VIEWPORTS)[number];

export type Severity = "major" | "minor";
export type Finding = { id: string; rule: string; severity: Severity; screen: string; viewport: string; selector: string; detail: string; screenshot: string };

/** The manual-finding vocabulary (`e2e/fixtures/audit/manual-findings.json`). */
export const MANUAL_CHECKS = ["visible", "hasAccessibleName", "textEquals", "minSize", "noOverflow", "contrastAtLeast", "focusVisible", "noOverlap", "onTop", "tabsBefore", "noRunIn"] as const;
export type ManualCheck = (typeof MANUAL_CHECKS)[number];
export type ManualFinding = { id: string; screen: string; viewport?: string; selector: string; check: ManualCheck; value?: unknown; note: string };

export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"] as const;
export const OVERFLOW_SLACK_PX = 1;
export const HIT_TARGET_MIN_PX = 24;
export const LAYOUT_SHIFT_MAX = 0.1;
export const FOCUS_TAB_STOPS = 40;
/** Review M2: Radix focus guards the focus walk skipped (behind an open non-modal menu), for the audit's evidence. */
export const focusGuardSkips = { count: 0 };
const AXE_SOURCE_PATH = createRequire(join(repoRoot, "package.json")).resolve("axe-core/axe.min.js");

export const findingId = (rule: string, screen: string, viewport: string, selector: string): string =>
  createHash("sha1").update(`${rule}|${screen}|${viewport}|${selector}`).digest("hex");

export const screenshotRel = (screen: string, viewport: string): string => `audit/${screen}--${viewport}.png`;

// ---------------------------------------------------------------- screens

export type AuditContext = { page: Page; app: ElectronApplication; seed: DemoSeed; dataDir: string; viewport: string };
export type AuditScreen = {
  name: string;
  /** Reached in a second app on a fresh home with no projects. */
  empty?: boolean;
  reach: (ctx: AuditContext) => Promise<void>;
  /** Undoes what `reach` started (a running turn, an open dialog), so the next screen starts clean. */
  leave?: (ctx: AuditContext) => Promise<void>;
  /** Only at these viewports (`AUDIT_VIEWPORTS` names); every one when absent. */
  viewports?: readonly string[];
};

/**
 * The sidebar's two tabs (2026-12-15) both stay in the DOM, the inactive one `hidden`, and the
 * chosen tab is remembered: after a Projects screen (`openAccordion`), the first `thread-row` in the
 * DOM is a hidden Recents row. Chat rows are therefore read from the Recents tab, which lists every
 * chat, shown first (`showRecentRows`).
 */
const RECENT_ROWS = '[data-testid="sidebar-recent"] [data-testid="thread-row"]';
const recentRows = (page: Page): Locator => page.locator(RECENT_ROWS);
const threadRow = (page: Page, threadId: string): Locator => page.locator(`${RECENT_ROWS}[data-thread-id="${threadId}"]`).first();
async function showRecentRows(page: Page): Promise<Locator> {
  await showSidebarTab(page, "recents", UI_MS);
  return recentRows(page);
}
/** `threadId`'s row under Recents, the tab shown first, visible. */
async function showThreadRow(page: Page, threadId: string): Promise<Locator> {
  await showRecentRows(page);
  const row = threadRow(page, threadId);
  await expect(row).toBeVisible({ timeout: UI_MS });
  return row;
}
/**
 * AFT-578: the window's layout (sidebar, side column, dock groups and their tabs, chat panels),
 * appended to the audit console log. The chat-rail-preview screen writes it when the long thread's
 * panel is under the rail's width, so a run that skips the hover says what took the room.
 */
async function logLayout(page: Page, label: string): Promise<void> {
  const layout = await page.evaluate(() => {
    const box = (el: Element): string => {
      const r = el.getBoundingClientRect();
      return `${Math.round(r.x)}+${Math.round(r.width)}x${Math.round(r.height)}`;
    };
    return {
      window: window.innerWidth,
      sidebar: [...document.querySelectorAll('[data-testid="sidebar"]')].map(box),
      sidePanel: [...document.querySelectorAll('[data-testid="side-panel"]')].map((el) => `${el.getAttribute("data-open")}:${box(el)}`),
      groups: [...document.querySelectorAll(".dv-groupview")].map((g) => `${box(g)}{${[...g.querySelectorAll(".dv-tab")].map((t) => (t.textContent ?? "").trim().slice(0, 20)).join("|")}}`),
      chatPanels: [...document.querySelectorAll('[data-testid="chat-panel"]')].map((el) => `${el.getAttribute("data-thread-id")?.slice(0, 8)}[${box(el)}]`),
    };
  });
  mkdirSync(dirname(AUDIT_CONSOLE_LOG), { recursive: true });
  appendFileSync(AUDIT_CONSOLE_LOG, `layout ${label}\t${JSON.stringify(layout)}\n`);
}

/**
 * The panel's width once the dock has laid it out: read until two reads a frame apart agree. A
 * read right after a tab switch or a side-column toggle can see a group the dock has not resized
 * yet (the audit's console log showed groups 420 px short just after a side-panel screen's leave).
 */
async function settledWidth(page: Page, panel: Locator): Promise<number> {
  let last = -1;
  let width = -2;
  await expect
    .poll(
      async () => {
        last = width;
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        width = Math.round((await panel.boundingBox())?.width ?? 0);
        return width > 0 && width === last;
      },
      { timeout: UI_MS },
    )
    .toBe(true);
  return width;
}
const panelOfThread = (page: Page, threadId: string): Locator => page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);

/** Escape a few times: closes Spotlight, menus, dialogs and previews left by the previous screen. */
export async function resetScreen(page: Page): Promise<void> {
  for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
  await page.mouse.move(2, 2);
  // The previous screen's focus-invisible walk leaves keyboard focus (and its :focus-visible
  // ring) on whatever it last reached, often the sidebar's Search; a screen starts unfocused, as
  // at launch, and the walk itself still checks every ring (unslop audit, item 12).
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** Opens `projectId`'s accordion under the panel's Projects (by its event handler), when it is closed. */
async function openAccordion(page: Page, projectId: string): Promise<void> {
  await showSidebarTab(page, "projects", UI_MS);
  const accordion = page.locator(`[data-testid="sidebar-project"][data-project-id="${projectId}"]`).first();
  await expect(accordion).toBeVisible({ timeout: UI_MS });
  if ((await accordion.getAttribute("data-open")) !== "true") await accordion.getByTestId("sidebar-project-toggle").dispatchEvent("click");
  await expect(accordion).toHaveAttribute("data-open", "true", { timeout: UI_MS });
}

/** Opens a thread by id from the sidebar and waits for its composer. */
export async function openThreadById(page: Page, threadId: string): Promise<Locator> {
  // Recents lists every project's chats (the rail picks no project any more).
  const row = await showThreadRow(page, threadId);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  const panel = panelOfThread(page, threadId);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
}

/** A fresh thread in `projectId` (title carries the viewport, so each viewport gets its own), opened. */
async function freshThread(ctx: AuditContext, label: string, mode: "auto" | "ask" = "auto"): Promise<{ id: string; panel: Locator }> {
  const t = await createThread(ctx.page, ctx.seed.projectIds.comet!, `${label} (${ctx.viewport})`, { permissionMode: mode });
  await showThreadRow(ctx.page, t.id);
  return { id: t.id, panel: await openThreadById(ctx.page, t.id) };
}

async function sendInPanel(panel: Locator, text: string): Promise<void> {
  await panel.getByTestId("composer-input").fill(text);
  await panel.getByTestId("composer-send").click();
}

/** The board of the demo's board project, ready. */
async function openDemoBoard(ctx: AuditContext): Promise<Locator> {
  const { page, seed } = ctx;
  const board = readyBoard(page, seed.boardProjectId);
  if ((await board.count()) > 0 && (await board.isVisible())) return board;
  // The project's rail tile, then the Board card and its Boards menu's row, by their event handlers:
  // after the terminal screen the pointer click on the sidebar timed out at every viewport (seen
  // 2026-12-07, `reach-failed board-busy`), and the screen under test is the board, not the way to
  // it. The card's caret opens its picker on click (a Radix popover), its row picks on click.
  await page.getByTestId("sidebar-board-switch").first().dispatchEvent("click");
  await page.locator(`[data-testid="sidebar-board-option"][data-project-id="${seed.boardProjectId}"]`).first().dispatchEvent("click");
  await expect(board).toBeVisible({ timeout: UI_MS });
  return board;
}

/**
 * Goals 2: the demo board's goal with two cards, made by each goals screen and deleted when it
 * leaves (`dropDemoGoal`), so no later screen sees a goal or its cards. Both cards in Backlog:
 * nothing starts an agent on the demo board.
 */
const DEMO_GOAL = "Ship the new checkout";
const demoGoalCards: string[] = [];
async function openDemoGoal(ctx: AuditContext): Promise<void> {
  await openDemoBoard(ctx);
  const chip = ctx.page.getByTestId("goal-chip").filter({ hasText: DEMO_GOAL });
  if ((await chip.count()) > 0) return;
  const goal = await rawRpc(ctx.page, "CreateCard", { projectId: ctx.seed.boardProjectId, column: "backlog", title: DEMO_GOAL, kind: "goal" });
  if (!goal.ok) throw new Error(`demo goal: ${goal.tag}`);
  const goalId = (goal.value as { id: string }).id;
  demoGoalCards.push(goalId);
  for (const [column, title] of [
    ["backlog", "Design the checkout steps"],
    ["backlog", "Wire the payment form to the new totals endpoint"],
  ] as const) {
    const child = await rawRpc(ctx.page, "CreateCard", { projectId: ctx.seed.boardProjectId, column, title, parentId: goalId });
    if (!child.ok) throw new Error(`demo goal card: ${child.tag}`);
    demoGoalCards.push((child.value as { id: string }).id);
  }
  await expect(chip).toHaveCount(1, { timeout: UI_MS });
}

async function dropDemoGoal(page: Page): Promise<void> {
  for (const cardId of demoGoalCards.splice(0).reverse()) await rawRpc(page, "DeleteCard", { cardId });
  await expect(page.getByTestId("goal-chip").filter({ hasText: DEMO_GOAL })).toHaveCount(0, { timeout: UI_MS });
}

/**
 * UI 2: beacon-api's Source Control panel from the sidebar panel header's git line, with a modified and an
 * untracked file (written once; later visits find them), the modified file's diff open.
 */
async function openDemoScm(ctx: AuditContext): Promise<Locator> {
  const { page, seed } = ctx;
  const repo = seed.repos.beacon!;
  writeFileSync(join(repo, "src/server.ts"), "export const port = 8081;\n");
  writeFileSync(join(repo, "NOTES.md"), "# Notes\n");
  const projectId = seed.projectIds.beacon!;
  // The git line is on the project's accordion row under Projects, while it is open.
  await openAccordion(page, projectId);
  // The window's focus re-reads the sidebar's git status at once (else on its next poll).
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const line = page.locator(`[data-testid="project-git"][data-project-id="${projectId}"]`);
  await expect(line).toHaveAttribute("data-dirty", "true", { timeout: UI_MS });
  await line.dispatchEvent("click");
  const panel = page.locator(`[data-testid="scm-panel"][data-project-id="${projectId}"]`);
  await expect(panel).toHaveAttribute("data-state", "ok", { timeout: UI_MS });
  const row = panel.locator('[data-testid="scm-row"][data-group="changes"][data-path="src/server.ts"]');
  await expect(row).toBeVisible({ timeout: UI_MS });
  await expect(panel.locator('[data-testid="scm-row"][data-group="untracked"][data-path="NOTES.md"]')).toBeVisible({ timeout: UI_MS });
  await row.getByTestId("scm-row-open").click();
  await expect(panel.getByTestId("scm-diff")).toHaveAttribute("data-path", "src/server.ts", { timeout: UI_MS });
  return panel;
}

/** The Editor audit's chat (one, reused by every theme's screen). */
const editorChat: { threadId: string | null } = { threadId: null };

/**
 * Side panel Editor (2026-12-10): beacon-api's files in a chat's Editor tab, the tree open on
 * `src/`, `src/server.ts` open in CodeMirror (the token-built theme), its git dot showing.
 */
async function openDemoEditor(ctx: AuditContext): Promise<void> {
  const { page, seed } = ctx;
  const repo = seed.repos.beacon!;
  writeFileSync(join(repo, "src/server.ts"), "export const port = 8081;\n");
  const threadId = editorChat.threadId ?? (await createThread(page, seed.projectIds.beacon!, "Editor audit", { permissionMode: "auto" })).id;
  editorChat.threadId = threadId;
  await showThreadRow(page, threadId);
  await openThreadById(page, threadId);
  if ((await page.getByTestId("side-panel").getAttribute("data-open")) !== "true") await page.getByTestId("toggle-side-panel").click();
  const editor = page.getByTestId("editor-tab");
  if ((await editor.count()) === 0) {
    const tab = page.locator('[data-testid="side-tab"][data-kind="editor"]');
    if ((await tab.count()) > 0) await tab.first().click();
    else await page.locator('[data-testid="side-kind-card"][data-kind="editor"]').click();
  }
  await expect(editor).toBeVisible({ timeout: UI_MS });
  const src = page.locator('[data-testid="editor-tree-row"][data-path="src"]');
  await expect(src).toBeVisible({ timeout: UI_MS });
  if ((await src.getAttribute("aria-expanded")) !== "true") await src.click();
  await page.locator('[data-testid="editor-tree-row"][data-path="src/server.ts"]').click();
  await expect(page.getByTestId("editor-code")).toHaveAttribute("data-path", "src/server.ts", { timeout: UI_MS });
  await expect(page.locator(".cm-content")).toContainText("8081", { timeout: UI_MS });
}

/** The Changes audit's chat (one, reused by every theme's screen). */
const changesChat: { threadId: string | null } = { threadId: null };

/**
 * Side panel Changes (2026-12-10): beacon-api's uncommitted edit in a chat's Changes tab, the
 * file listed with its status letter and counts, its diff below (the diff renderer in the theme).
 */
async function openDemoChanges(ctx: AuditContext): Promise<void> {
  const { page, seed } = ctx;
  const repo = seed.repos.beacon!;
  writeFileSync(join(repo, "src/server.ts"), "export const port = 8082;\n");
  const threadId = changesChat.threadId ?? (await createThread(page, seed.projectIds.beacon!, "Changes audit", { permissionMode: "auto" })).id;
  changesChat.threadId = threadId;
  await showThreadRow(page, threadId);
  await openThreadById(page, threadId);
  if ((await page.getByTestId("side-panel").getAttribute("data-open")) !== "true") await page.getByTestId("toggle-side-panel").click();
  const changes = page.getByTestId("changes-tab");
  if ((await changes.count()) === 0) {
    const tab = page.locator('[data-testid="side-tab"][data-kind="changes"]');
    if ((await tab.count()) > 0) await tab.first().click();
    else await page.locator('[data-testid="side-kind-card"][data-kind="changes"]').click();
  }
  await expect(changes).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("changes-refresh").click();
  const row = page.locator('[data-testid="changes-row"][data-path="src/server.ts"]');
  await expect(row).toBeVisible({ timeout: UI_MS });
  await row.locator("button").first().click();
  await expect(page.getByTestId("changes-file")).toHaveAttribute("data-path", "src/server.ts", { timeout: UI_MS });
}

/** The Notes audit's chat and notes (made once, reused by every theme's screens). */
const notesAudit: { threadId: string | null; noteId: string | null } = { threadId: null, noteId: null };

/**
 * Side panel Notes (2026-12-10): beacon-api's notes (a pinned one, two more, one archived) in a
 * chat's Notes tab; `open` shows the first note in its editor (`preview`: rendered markdown).
 */
async function openDemoNotes(ctx: AuditContext, open: "list" | "editor" | "preview"): Promise<void> {
  const { page, seed } = ctx;
  const projectId = seed.projectIds.beacon!;
  if (notesAudit.noteId === null) {
    const make = async (title: string, body: string): Promise<string> => {
      const r = await rawRpc(page, "CreateNote", { projectId, title, body });
      expect(r.ok).toBe(true);
      return (r as { ok: true; value: { id: string } }).value.id;
    };
    const plan = await make("Release plan", "# Release plan\n\n- [x] Cut the branch\n- [ ] Ship **1.4**\n\n> Keep the `port` at 8081.\n");
    await make("API ideas", "Rate limits per key.");
    await make("Meeting notes", "Talked about the beacon dashboard.");
    const old = await make("Old draft", "Not needed any more.");
    expect((await rawRpc(page, "SetNotePinned", { id: plan, pinned: true })).ok).toBe(true);
    expect((await rawRpc(page, "SetNoteArchived", { id: old, archived: true })).ok).toBe(true);
    notesAudit.noteId = plan;
  }
  const threadId = notesAudit.threadId ?? (await createThread(page, projectId, "Notes audit", { permissionMode: "auto" })).id;
  notesAudit.threadId = threadId;
  await showThreadRow(page, threadId);
  await openThreadById(page, threadId);
  if ((await page.getByTestId("side-panel").getAttribute("data-open")) !== "true") await page.getByTestId("toggle-side-panel").click();
  const notes = page.getByTestId("notes-tab");
  if ((await notes.count()) === 0) {
    const tab = page.locator('[data-testid="side-tab"][data-kind="notes"]');
    if ((await tab.count()) > 0) await tab.first().click();
    else await page.locator('[data-testid="side-kind-card"][data-kind="notes"]').click();
  }
  await expect(notes).toBeVisible({ timeout: UI_MS });
  if ((await page.getByTestId("note-view").count()) > 0) await page.getByTestId("note-back").click();
  await expect(page.getByTestId("note-row").first()).toBeVisible({ timeout: UI_MS });
  if (open === "list") {
    const toggle = page.getByTestId("notes-archived-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(page.getByTestId("notes-archived")).toBeVisible();
    return;
  }
  await page.locator(`[data-testid="note-row"][data-note-id="${notesAudit.noteId}"] button`).click();
  await expect(page.getByTestId("note-view")).toBeVisible({ timeout: UI_MS });
  const toggle = page.getByTestId("note-preview-toggle");
  const previewing = (await toggle.getAttribute("aria-pressed")) === "true";
  if (previewing !== (open === "preview")) await toggle.click();
  if (open === "preview") await expect(page.getByTestId("note-preview")).toContainText("Release plan", { timeout: UI_MS });
  else await expect(page.locator('[data-testid="note-editor"] .cm-content')).toContainText("Cut the branch", { timeout: UI_MS });
}

const streaming: { threadId: string | null } = { threadId: null };
/** The theme a design-system screen replaced, restored by its `leave`. */
const dsPrevious: { theme: { id: string; scheme: string } | null } = { theme: null };

/** The Settings tabs with an audit screen of their own (UI 4). */
const SETTINGS_AUDIT_TABS = ["appearance", "voice", "sandbox", "device", "browser", "mcp", "remote"] as const;

export const AUDIT_SCREENS: readonly AuditScreen[] = [
  { name: "empty-app", empty: true, reach: async ({ page }) => expect(page.getByTestId("projects-empty")).toBeVisible({ timeout: UI_MS }) },
  {
    name: "sidebar-busy",
    reach: async ({ page }) => {
      await expect(page.getByTestId("sidebar")).toBeVisible();
      await expect((await showRecentRows(page)).nth(9)).toBeVisible({ timeout: UI_MS });
    },
  },
  {
    name: "chat-rich",
    reach: async (ctx) => {
      const panel = await openThreadById(ctx.page, ctx.seed.threadIds.needle!);
      await expect(panel.getByTestId("message-assistant").first()).toBeVisible({ timeout: UI_MS });
      await expect(panel.locator('[data-testid="md-mermaid"][data-state="rendered"]').first()).toBeVisible({ timeout: UI_MS });
    },
  },
  {
    name: "chat-streaming",
    reach: async (ctx) => {
      const { id, panel } = await freshThread(ctx, "Streaming demo");
      streaming.threadId = id;
      await sendInPanel(panel, "hang streaming demo");
      await expect(panel.getByTestId("turn-running").first()).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      if (streaming.threadId !== null) await rawRpc(page, "InterruptTurn", { threadId: streaming.threadId });
      streaming.threadId = null;
    },
  },
  {
    name: "chat-approval",
    reach: async (ctx) => {
      const { panel } = await freshThread(ctx, "Approval demo", "ask");
      await sendInPanel(panel, "ask approval demo");
      await expect(panel.getByTestId("approval-card").first()).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      const deny = page.getByTestId("approval-deny").first();
      if (await deny.isVisible().catch(() => false)) await deny.click();
    },
  },
  {
    name: "chat-failed",
    reach: async (ctx) => {
      const { panel } = await freshThread(ctx, "Failure demo");
      await sendInPanel(panel, "fail failure demo");
      await expect(panel.getByTestId("turn-error").first()).toBeVisible({ timeout: UI_MS });
    },
  },
  {
    name: "chat-tools-expanded",
    reach: async (ctx) => {
      const { panel } = await freshThread(ctx, "Tools demo");
      await sendInPanel(panel, "tools-canary tools demo");
      const row = panel.getByTestId("tool-row").first();
      await openEndedSteps(panel);
      await expect(row).toBeVisible({ timeout: UI_MS });
      await row.getByRole("button").first().click();
      await expect(panel.getByTestId("reasoning").first()).toBeVisible({ timeout: UI_MS });
    },
  },
  {
    name: "composer-draft",
    reach: async ({ page }) => {
      await page.getByTestId("new-chat").first().click();
      const draft = draftPanel(page);
      await expect(draft).toBeVisible({ timeout: UI_MS });
      await draft.getByTestId("composer-input").fill("A draft message that is not sent yet, long enough to wrap onto a second line in a compact window.");
    },
    leave: async ({ page }) => {
      await draftPanel(page).getByTestId("composer-input").fill("");
      await page.keyboard.press("Meta+KeyW");
    },
  },
  // New chat screen: a project's draft chat is Home v2 (the tile, the pill, the title, the
  // composer, the chats to pick up), in every theme; the other themes at the default viewport.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `new-chat-home-${theme.id}`,
      ...(theme.id === "graphite" ? {} : { viewports: ["default"] }),
      reach: async ({ page }) => {
        dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(page, theme);
        await page.getByTestId("new-chat").first().click();
        const draft = draftPanel(page).getByTestId("draft-thread");
        await expect(draft.getByRole("heading", { name: "What should we build?" })).toBeVisible({ timeout: UI_MS });
        await expect(draft.getByTestId("home-recent")).toBeVisible({ timeout: UI_MS });
      },
      leave: async ({ page }) => {
        await page.keyboard.press("Meta+KeyW");
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        await resetScreen(page);
      },
    }),
  ),
  {
    name: "review-pane",
    reach: async (ctx) => {
      appendFileSync(join(ctx.seed.repos.atlas!, "README.md"), `\nAn unstaged change for the review pane (${ctx.viewport}).\n`);
      // The 500-turn thread belongs to atlas-web, the repo just changed.
      const panel = await openThreadById(ctx.page, ctx.seed.longThreadId);
      // The stat toggles the pane (aria-pressed): open it only if it is closed. T6 round 1 (M5): at
      // default the pane was still open from compact, so the click closed it and the reach failed.
      const stat = panel.getByTestId("chat-diff-stat");
      if ((await stat.getAttribute("aria-pressed")) !== "true") await stat.click();
      await expect(panel.getByTestId("review-pane")).toBeVisible({ timeout: UI_MS });
    },
    leave: async (ctx) => {
      // Closed through the stat's own toggle (the pane's close button was not reachable at compact).
      const stat = panelOfThread(ctx.page, ctx.seed.longThreadId).getByTestId("chat-diff-stat");
      // A panel under 720 px shows the pane over the conversation (inert, the stat included): its
      // own close button closes it there (at compact since the sidebar rail took 56 px).
      const close = panelOfThread(ctx.page, ctx.seed.longThreadId).getByTestId("review-close");
      if (await close.isVisible().catch(() => false)) await close.click();
      else if ((await stat.getAttribute("aria-pressed").catch(() => null)) === "true") await stat.click();
      // Round 2 (R1-M3): the close is checked, never swallowed. A pane left open would turn the
      // next viewport's reach into a close and every screen after it into the wrong picture.
      await expect(stat, "review-pane leave: the review pane did not close").toHaveAttribute("aria-pressed", "false", { timeout: UI_MS });
      await expect(panelOfThread(ctx.page, ctx.seed.longThreadId).getByTestId("review-pane"), "review-pane leave: the review pane is still shown").toBeHidden({ timeout: UI_MS });
    },
  },
  {
    name: "terminal",
    reach: async ({ page }) => {
      await page.keyboard.press("Meta+KeyJ");
      await expect(page.locator('[data-testid="terminal-panel"][data-state="live"]').first()).toBeVisible({ timeout: UI_MS });
      await sleep(500);
    },
  },
  {
    name: "board-busy",
    reach: async (ctx) => {
      const board = await openDemoBoard(ctx);
      for (const badge of ["running", "needs-approval", "queued", "interrupted", "failed"]) {
        await expect(board.locator(`[data-testid="board-card"][data-badge="${badge}"]`).first()).toBeVisible({ timeout: UI_MS });
      }
    },
  },
  {
    name: "card-drawer",
    reach: async (ctx) => {
      await openDemoBoard(ctx);
      await card(ctx.page, `Spotlight ${ctx.seed.needles.cardTitle} checklist`).getByTestId("board-card-handle").click();
      const drawer = ctx.page.getByTestId("card-drawer");
      await expect(drawer).toBeVisible({ timeout: UI_MS });
      await drawerTab(ctx.page, "overview");
      await drawer.getByTestId("drawer-description-preview").click();
      await expect(drawer.getByTestId("drawer-description-rendered")).toBeVisible();
    },
    leave: async ({ page }) => {
      const close = page.getByTestId("drawer-close");
      if (await close.isVisible().catch(() => false)) await close.click();
    },
  },
  // Phase 13 Task 3: the drawer's Tests section in each state the seed gives it.
  ...(
    [
      ["card-drawer-tests-failed", "Fix the checkout total", "failed"],
      ["card-drawer-test-error", "Add the cart smoke test", "error"],
      ["card-drawer-tests-passed", "Check the empty cart", "passed"],
    ] as const
  ).map(
    ([name, title, result]): AuditScreen => ({
      name,
      reach: async (ctx) => {
        await openDemoBoard(ctx);
        await card(ctx.page, title).getByTestId("board-card-handle").click();
        const drawer = ctx.page.getByTestId("card-drawer");
        // UI 5: the report is the drawer's Tests tab (a Done card's drawer opens on Overview).
        await drawerTab(ctx.page, "tests");
        await expect(drawer.getByTestId("drawer-tests")).toHaveAttribute("data-result", result, { timeout: UI_MS });
        if (result === "failed") await expect(drawer.getByTestId("drawer-test-shot")).toBeVisible({ timeout: UI_MS });
        if (result === "error") await expect(drawer.getByTestId("drawer-set-up-e2e")).toBeVisible({ timeout: UI_MS });
        // The screenshot shows the section itself (it sits below the card's fields).
        await drawer.getByTestId("drawer-tests").scrollIntoViewIfNeeded();
      },
      leave: async ({ page }) => {
        const close = page.getByTestId("drawer-close");
        if (await close.isVisible().catch(() => false)) await close.click();
      },
    }),
  ),
  // UI 5: the drawer's Review tab (findings of every severity, long texts and a long path: the
  // long-findings layout) and its Activity timeline, at every viewport.
  ...(
    [
      ["card-drawer-review", "review"],
      ["card-drawer-activity", "activity"],
    ] as const
  ).map(
    ([name, tab]): AuditScreen => ({
      name,
      reach: async (ctx) => {
        await openDemoBoard(ctx);
        await card(ctx.page, "Tidy the cart totals").getByTestId("board-card-handle").click();
        const drawer = ctx.page.getByTestId("card-drawer");
        await expect(drawer).toBeVisible({ timeout: UI_MS });
        await drawerTab(ctx.page, tab);
        if (tab === "review") await expect(drawer.getByTestId("drawer-review-finding")).toHaveCount(5, { timeout: UI_MS });
        else await expect(drawer.getByTestId("drawer-activity-line").first()).toBeVisible({ timeout: UI_MS });
      },
      leave: async ({ page }) => {
        const close = page.getByTestId("drawer-close");
        if (await close.isVisible().catch(() => false)) await close.click();
      },
    }),
  ),
  // UI 5: the drawer in every theme (contrast: no grey on grey): the Review tab of the stuck card
  // and the Tests tab of the failed one (its long pre-existing failure folded to six lines), at the
  // default viewport. The theme before is put back on leave.
  ...DS_THEMES.flatMap((theme) =>
    (
      [
        ["review", "Tidy the cart totals"],
        ["tests", "Fix the checkout total"],
      ] as const
    ).map(
      ([tab, title]): AuditScreen => ({
        name: `card-drawer-ui5-${tab}-${theme.id}`,
        viewports: ["default"],
        reach: async (ctx) => {
          dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
          await applyTheme(ctx.page, theme);
          await openDemoBoard(ctx);
          await card(ctx.page, title).getByTestId("board-card-handle").click();
          const drawer = ctx.page.getByTestId("card-drawer");
          await expect(drawer).toBeVisible({ timeout: UI_MS });
          await drawerTab(ctx.page, tab);
          if (tab === "tests") await expect(drawer.getByTestId("drawer-test-preexisting")).toBeVisible({ timeout: UI_MS });
        },
        leave: async ({ page }) => {
          const close = page.getByTestId("drawer-close");
          if (await close.isVisible().catch(() => false)) await close.click();
          const back = dsPrevious.theme;
          dsPrevious.theme = null;
          if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        },
      }),
    ),
  ),
  {
    // Phase 13 review M8: the board header's "Tests" button and its settings dialog.
    name: "test-settings",
    reach: async (ctx) => {
      await openDemoBoard(ctx);
      // Board settings › Advanced › Tests (the board's `…` menu is gone, 2026-12-19).
      await openBoardSettings(ctx.page, "advanced");
      await expect(ctx.page.getByTestId("board-test-settings")).toBeVisible({ timeout: UI_MS });
      await expect(ctx.page.getByTestId("test-settings-detected")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      await closeBoardSettings(page);
    },
  },
  // UI 7: the board (toolbar, columns, cards) in every theme: the default theme is the board's own
  // screens at every viewport; the others at the default one. The theme before is put back on leave.
  ...DS_THEMES.filter((theme) => theme.id !== "graphite").map(
    (theme): AuditScreen => ({
      name: `board-ui7-${theme.id}`,
      viewports: ["default"],
      reach: async (ctx) => {
        dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(ctx.page, theme);
        await openDemoBoard(ctx);
        await expect(ctx.page.getByTestId("board-toolbar")).toBeVisible({ timeout: UI_MS });
      },
      leave: async ({ page }) => {
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  // Sidebar panel v2: the panel in every theme, the workspace (its header and count, the Board card,
  // Pinned, Recents and the Projects accordions), the board project's accordion open (its chats and
  // git line) and that with the Boards menu open (design sync 2026-12-14; the rail picks no project
  // since 2026-12-15). The default viewport only; the theme is put back on leave.
  ...DS_THEMES.flatMap((theme) =>
    (["all", "project", "boards"] as const).map(
      (view): AuditScreen => ({
        name: `sidebar-v2-${view}-${theme.id}`,
        viewports: ["default"],
        reach: async (ctx) => {
          const { page, seed } = ctx;
          dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
          await applyTheme(page, theme);
          // The panel always shows the whole workspace; "project" opens the board project's accordion.
          if (view !== "all") await openAccordion(page, seed.boardProjectId);
          await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all", { timeout: UI_MS });
          if (view === "all") {
            await expect(page.getByTestId("sidebar-all-name")).toBeVisible();
            await expect(page.getByTestId("sidebar-board")).toBeVisible({ timeout: UI_MS });
            await expect((await showRecentRows(page)).first()).toBeVisible({ timeout: UI_MS });
          } else {
            await expect(page.locator(`[data-testid="sidebar-project-header"][data-project-id="${seed.boardProjectId}"]`)).toBeVisible({ timeout: UI_MS });
            await expect(page.getByTestId("sidebar-board")).toBeVisible({ timeout: UI_MS });
          }
          if (view === "boards") {
            await page.getByTestId("sidebar-board-switch").first().dispatchEvent("click");
            await expect(page.getByTestId("sidebar-board-option").first()).toBeVisible({ timeout: UI_MS });
            await expect(page.getByTestId("sidebar-board-new")).toBeVisible();
          }
        },
        leave: async ({ page }) => {
          // The Boards menu closes first (Escape), so the next screen starts with none open. Opened by a
          // dispatched click, the picker may not hold the focus: the card's caret toggle closes it then.
          const menu = page.getByTestId("sidebar-boards-menu");
          if (await menu.isVisible().catch(() => false)) {
            await page.keyboard.press("Escape");
            if (await menu.isVisible().catch(() => false)) {
              await page.getByTestId("sidebar-board-switch").first().dispatchEvent("click");
            }
          }
          await expect(menu).toHaveCount(0, { timeout: UI_MS });
          await expect(page.getByTestId("sidebar-board-switch").first()).toHaveAttribute("aria-expanded", "false");
          const back = dsPrevious.theme;
          dsPrevious.theme = null;
          if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        },
      }),
    ),
  ),
  // UI 8: the desktop launch screen (apps/web/src/launch/) in every theme, put back over the app
  // (diagnostics `__aftermathLaunchScreen`); the audit runs under Reduce Motion, so the mark is
  // still. The default viewport only; the theme before is put back on leave.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `launch-screen-${theme.id}`,
      viewports: ["default"],
      reach: async (ctx) => {
        dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(ctx.page, theme);
        await ctx.page.evaluate(() => (window as unknown as { __aftermathLaunchScreen: (open: boolean) => void }).__aftermathLaunchScreen(true));
        await expect(ctx.page.locator('[data-testid="launch-screen"] svg.am-mark')).toBeAttached({ timeout: UI_MS });
      },
      leave: async ({ page }) => {
        await page.evaluate(() => (window as unknown as { __aftermathLaunchScreen?: (open: boolean) => void }).__aftermathLaunchScreen?.(false));
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  {
    // Board settings at General (the board's old `…` menu, agents at once included, lives here).
    name: "board-settings",
    reach: async (ctx) => {
      await openDemoBoard(ctx);
      await openBoardSettings(ctx.page, "general");
      await expect(ctx.page.getByTestId("board-settings")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      await closeBoardSettings(page);
    },
  },
  {
    // UI 7: the toolbar's merge queue chip and its popover (Pause, Merge now).
    name: "board-merge-queue",
    reach: async (ctx) => {
      await openDemoBoard(ctx);
      await ctx.page.getByTestId("board-merge-chip").click();
      await expect(ctx.page.getByTestId("board-merge-tools")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      if (await page.getByTestId("board-merge-tools").isVisible().catch(() => false)) await page.keyboard.press("Escape");
      await expect(page.getByTestId("board-merge-tools")).toBeHidden({ timeout: UI_MS });
    },
  },
  {
    name: "new-card",
    reach: async (ctx) => {
      const board = await openDemoBoard(ctx);
      const todo = board.locator('[data-testid="board-column"][data-column="todo"]');
      await todo.getByTestId("new-card").click();
      await todo.getByTestId("new-card-input").fill("A new card title");
    },
    leave: async ({ page }) => {
      // T6 round 1: a page-level Escape missed the input once the audit's focus walk had moved focus,
      // and a non-empty form stays open on blur, so the next viewport found no "new card" button.
      const input = page.getByTestId("new-card-input");
      if (await input.isVisible().catch(() => false)) {
        await input.fill("");
        await input.press("Escape");
      }
    },
  },
  // UI v2 Pull requests, UI v3 Git page: Filter (the sort in its menu) beside the state tabs, in
  // every theme: the default theme ("pull-requests") at every viewport, the others at
  // the default one. The theme in force before is put back on leave, and nothing stays open or
  // focused for the next screen (usage opens with ⌘U).
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: theme.id === "graphite" ? "pull-requests" : `pull-requests-${theme.id}`,
      ...(theme.id === "graphite" ? {} : { viewports: ["default"] }),
      reach: async ({ page }) => {
        dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(page, theme);
        // A dispatched click: the sidebar footer may sit under an earlier screen's overlay at a narrow viewport.
        await page.getByTestId("sidebar-pull-requests").first().dispatchEvent("click");
        // UI v3: Git opens the Git page (scm/git-page.tsx); its Pull requests tab, whichever tab
        // an earlier screen left it on.
        const prTab = page.getByTestId("scm-tab-pr").first();
        await expect(prTab).toBeVisible({ timeout: UI_MS });
        if ((await prTab.getAttribute("data-state")) !== "active") await prTab.click();
        const screen = page.getByTestId("pull-requests");
        await expect(screen).toBeVisible({ timeout: UI_MS });
        await expect(screen.getByTestId("pull-requests-filter")).toBeVisible({ timeout: UI_MS });
      },
      leave: async ({ page }) => {
        await resetScreen(page);
        await expect(page.locator('[role="menu"]')).toHaveCount(0, { timeout: UI_MS });
        // Closed (UI v3: the Git page is a dock tab), so the next screens never show it.
        const tab = page.locator('[data-testid="dock-tab"][data-panel-id="prs"]');
        for (let i = await tab.count(); i > 0; i--) await tab.first().getByTestId("dock-tab-close").dispatchEvent("click");
        await expect(page.getByTestId("pull-requests")).toHaveCount(0, { timeout: UI_MS });
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  {
    name: "usage",
    reach: async ({ page }) => {
      await page.keyboard.press("Meta+KeyU");
      await expect(page.getByTestId("usage-panel")).toBeVisible({ timeout: UI_MS });
    },
  },
  // UI 3: the "Plan left" cards filled by "Check now" (the scripted agent's usage check), in every
  // theme: the default theme at every viewport, the others at the default one. The theme in force
  // before is put back on leave.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `usage-plan-left-${theme.id}`,
      ...(theme.id === "graphite" ? {} : { viewports: ["default"] }),
      reach: async ({ page }) => {
        dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(page, theme);
        await page.keyboard.press("Meta+KeyU");
        await expect(page.getByTestId("usage-panel")).toBeVisible({ timeout: UI_MS });
        const card = page.locator('[data-testid^="rate-limits-account-"]').first();
        await expect(card).toBeVisible({ timeout: UI_MS });
        if ((await card.getAttribute("data-has-data")) !== "true") {
          await card.locator('[data-testid^="usage-check-now-"]').click();
          await expect(card).toHaveAttribute("data-has-data", "true", { timeout: UI_MS });
        }
      },
      leave: async ({ page }) => {
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  {
    name: "settings",
    reach: async ({ page }) => {
      await page.keyboard.press("Meta+Comma");
      await expect(page.locator('[data-testid="settings-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
    },
  },
  { name: "spotlight-empty", reach: async ({ page }) => openSpotlight(page), leave: async ({ page }) => resetScreen(page) },
  {
    name: "spotlight-results",
    reach: async ({ page }) => {
      await openSpotlight(page);
      await typeQuery(page, "walkthrough");
      await expect(page.getByTestId("spotlight-item").nth(1)).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => resetScreen(page),
  },
  {
    name: "spotlight-no-results",
    reach: async ({ page }) => {
      await openSpotlight(page);
      await typeQuery(page, "qqqnomatchzz");
      await expect(page.getByTestId("spotlight-empty")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => resetScreen(page),
  },
  {
    name: "confirm-dialog",
    reach: async (ctx) => {
      await openDemoBoard(ctx);
      await dragCard(ctx.page, "hang demo running card", "todo", 0);
      await expect(ctx.page.getByTestId("confirm-dialog")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      const cancel = page.getByTestId("confirm-dialog-cancel");
      if (await cancel.isVisible().catch(() => false)) await cancel.click();
    },
  },
  {
    name: "toast",
    reach: async (ctx) => {
      await openDemoBoard(ctx);
      await dragCard(ctx.page, "Write the onboarding guide", "in_progress", 0);
      await expect(ctx.page.getByTestId("start-toast").first()).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => {
      const undo = page.getByTestId("start-toast-undo").first();
      if (await undo.isVisible().catch(() => false)) await undo.click();
    },
  },
  {
    name: "chat-rail-preview",
    reach: async (ctx) => {
      const panel = await openThreadById(ctx.page, ctx.seed.longThreadId);
      // Under TURN_RAIL_MIN_PANEL_PX (848) the rail is hidden by design (spec §11.7): at compact the
      // screen is the panel without a rail, never a hover that cannot happen. Decided on the settled
      // width, never a read the dock has not laid out yet (AFT-578).
      if ((await settledWidth(ctx.page, panel)) < TURN_RAIL_MIN_PANEL_PX) {
        // AFT-578: what took the room, for a run where m07 finds no preview.
        await logLayout(ctx.page, `chat-rail-preview--${ctx.viewport}`);
        await expect(panel.getByTestId("turn-rail")).toBeHidden({ timeout: UI_MS });
        return;
      }
      const turnId = ctx.seed.bookmarkedTurnIds.at(-1) ?? ctx.seed.longTurnIds.at(-1)!;
      // P10-R23: a tick far from the rail's view is mounted once the rail is scrolled to it.
      await scrollRailTo(panel, ctx.seed.longTurnIds.indexOf(turnId));
      await hoverTick(ctx.page, tickOf(panel, turnId));
    },
    leave: async ({ page }) => resetScreen(page),
  },
  {
    name: "settings-accounts-mcp",
    reach: async ({ page }) => {
      await page.keyboard.press("Meta+Comma");
      const panel = page.locator('[data-testid="settings-panel"][data-state="ready"]');
      await expect(panel).toBeVisible({ timeout: UI_MS });
      await panel.locator('[data-testid="settings-tab"][data-tab="accounts"]').click();
      // Lab's line shows by itself (its servers could not be shared); Work's is in its menu.
      await showMcpShare(page, SECOND_ACCOUNT.id);
      await expect(panel.getByTestId("account-mcp-share")).toHaveCount(2, { timeout: UI_MS });
      await panel.getByTestId("account-mcp-share").first().scrollIntoViewIfNeeded();
    },
  },
  {
    name: "spotlight-bookmarks",
    reach: async ({ page }) => {
      await openSpotlight(page);
      await expect(page.getByTestId("spotlight-group-bookmarks")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => resetScreen(page),
  },
  // T12 (spec §11.8): the New-chat menu, a worktree chat with its menu open, the dirty-remove dialog.
  {
    name: "new-chat-menu",
    reach: async ({ page }) => {
      await page.getByTestId("new-chat-menu").click();
      await expect(page.getByTestId("new-chat-worktree")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => resetScreen(page),
  },
  {
    name: "chat-worktree",
    reach: async (ctx) => {
      const panel = await openThreadById(ctx.page, worktreeThread(ctx));
      await expect(panel.getByTestId("chat-worktree-badge")).toBeVisible({ timeout: UI_MS });
      await panel.getByTestId("chat-worktree-menu").click();
      await expect(ctx.page.getByTestId("chat-worktree-remove")).toBeVisible({ timeout: UI_MS });
    },
    leave: async ({ page }) => resetScreen(page),
  },
  {
    name: "chat-remove-dirty",
    reach: async (ctx) => {
      const panel = await openThreadById(ctx.page, worktreeThread(ctx));
      await panel.getByTestId("chat-worktree-menu").click();
      await ctx.page.getByTestId("chat-worktree-remove").click();
      await ctx.page.getByTestId("chat-remove-confirm-dialog-confirm").click();
      await expect(ctx.page.getByTestId("chat-remove-dirty-dialog")).toBeVisible({ timeout: UI_MS });
    },
    // Cancel: the worktree (with its uncommitted file) must survive every viewport's visit.
    leave: async ({ page }) => {
      const cancel = page.getByTestId("chat-remove-dirty-dialog-cancel");
      if (await cancel.isVisible().catch(() => false)) await cancel.click();
      await resetScreen(page);
    },
  },
  // UI 0: the design-system primitives (the gallery, diagnostics runs only) in every theme. The
  // default theme at every viewport; the other themes at the default viewport (their layout is
  // the same, only the colours change). The theme in force before is put back on leave.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `design-system-${theme.id}`,
      ...(theme.id === "graphite" ? {} : { viewports: ["default"] }),
      reach: async ({ page }) => {
        dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(page, theme);
        await openGallery(page);
      },
      leave: async ({ page }) => {
        await closeGallery(page);
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        await resetScreen(page);
      },
    }),
  ),
  // UI 8: the gallery's colour section (palette, tinted icons, avatars, illustrations) scrolled
  // into view, in every theme at the default viewport.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `design-color-${theme.id}`,
      viewports: ["default"],
      reach: async ({ page }) => {
        dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(page, theme);
        const gallery = await openGallery(page);
        await gallery.getByTestId("ds-color").evaluate((el) => el.scrollIntoView({ block: "start" }));
      },
      leave: async ({ page }) => {
        await closeGallery(page);
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        await resetScreen(page);
      },
    }),
  ),
  // UI 2: Source Control, opened from the sidebar's git line, with changes in every group it can
  // show and a file's diff beside the list. The default theme at every viewport; the other themes
  // at the default viewport.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: theme.id === "graphite" ? "source-control" : `source-control-${theme.id}`,
      ...(theme.id === "graphite" ? {} : { viewports: ["default"] }),
      reach: async (ctx) => {
        if (theme.id !== "graphite") {
          dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
          await applyTheme(ctx.page, theme);
        }
        await openDemoScm(ctx);
      },
      leave: async ({ page }) => {
        await resetScreen(page);
        // Closed, so the next screens' focus walk never lands in its diff.
        const tab = page.locator('[data-testid="dock-tab"][data-kind="scm"]');
        for (let i = await tab.count(); i > 0; i--) await tab.first().getByTestId("dock-tab-close").dispatchEvent("click");
        await expect(page.getByTestId("scm-panel")).toHaveCount(0, { timeout: UI_MS });
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  // The side panel's Editor in every theme (its CodeMirror theme is built from the tokens), at the
  // default viewport.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `editor-${theme.id}`,
      viewports: ["default"],
      reach: async (ctx) => {
        dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(ctx.page, theme);
        await openDemoEditor(ctx);
      },
      leave: async ({ page }) => {
        await resetScreen(page);
        // The column closed, so the next screens see the dock as before.
        if ((await page.getByTestId("side-panel").getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  // The side panel's Changes tab in every theme (list, badge and diff), at the default viewport.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `changes-${theme.id}`,
      viewports: ["default"],
      reach: async (ctx) => {
        dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(ctx.page, theme);
        await openDemoChanges(ctx);
      },
      leave: async ({ page }) => {
        await resetScreen(page);
        if ((await page.getByTestId("side-panel").getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  // The side panel's Notes tab in every theme: the list (pinned, archived group open), the open
  // note's editor (its CodeMirror theme) and its rendered preview, at the default viewport.
  ...DS_THEMES.flatMap((theme) =>
    (["list", "editor", "preview"] as const).map(
      (open): AuditScreen => ({
        name: `notes-${open}-${theme.id}`,
        viewports: ["default"],
        reach: async (ctx) => {
          dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
          await applyTheme(ctx.page, theme);
          await openDemoNotes(ctx, open);
        },
        leave: async ({ page }) => {
          await resetScreen(page);
          if ((await page.getByTestId("side-panel").getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
          const back = dsPrevious.theme;
          dsPrevious.theme = null;
          if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        },
      }),
    ),
  ),
  // UI 4: every Settings tab on the primitives (General is `settings`, Accounts is
  // `settings-accounts-mcp`), at the default viewport; then General in every other theme.
  ...SETTINGS_AUDIT_TABS.map(
    (tab): AuditScreen => ({
      name: `settings-${tab}`,
      viewports: ["default"],
      reach: async ({ page }) => {
        await openSettingsTab(page, tab);
      },
      leave: async ({ page }) => resetScreen(page),
    }),
  ),
  ...DS_THEMES.filter((theme) => theme.id !== "graphite").map(
    (theme): AuditScreen => ({
      name: `settings-${theme.id}`,
      viewports: ["default"],
      reach: async ({ page }) => {
        dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(page, theme);
        await openSettingsTab(page, "general");
      },
      leave: async ({ page }) => {
        await resetScreen(page);
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
  // UI 13: Settings › Accounts (your Aftermath account, then one card per agent account) and its
  // Add account flow at the sign-in method step, in every theme.
  ...DS_THEMES.flatMap((theme) =>
    (["list", "add"] as const).map(
      (kind): AuditScreen => ({
        name: `ui13-accounts-${kind}-${theme.id}`,
        viewports: ["default"],
        reach: async ({ page }) => {
          dsPrevious.theme ??= await page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
          await applyTheme(page, theme);
          await openSettingsTab(page, "accounts");
          if (kind === "list") {
            // Design sync 2026-12-14: every agent shows its real logo in this theme (Antigravity
            // the Google AI mark, Codex OpenAI's, Claude its own), in the Agents list and on each
            // account's row. Then back to the top, so the screen is shot as the tab opens.
            const panel = page.locator('[data-testid="settings-panel"]');
            await expectAgentLogos(panel, theme.id);
            await scrollSettingsToTop(panel);
          }
          if (kind === "add") {
            const panel = page.locator('[data-testid="settings-panel"]');
            await panel.getByTestId("account-add").click();
            const dialog = page.getByTestId("account-sign-in-dialog");
            await dialog.getByTestId("account-add-next").click();
            await expect(dialog).toHaveAttribute("data-step", "method", { timeout: UI_MS });
          }
        },
        leave: async ({ page }) => {
          await resetScreen(page);
          const back = dsPrevious.theme;
          dsPrevious.theme = null;
          if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        },
      }),
    ),
  ),
  // Goals 2: the goals strip (one goal's filter on), Group by goal, and the goal's drawer, in every
  // theme; graphite's strip and lanes at every viewport. The drawer at the default viewport only,
  // as the UI 5 drawer screens (it lies over the toolbar's end). Each screen deletes its goal.
  ...DS_THEMES.flatMap((theme) =>
    (["strip", "lanes", "drawer"] as const).map(
      (kind): AuditScreen => ({
        name: `goals2-${kind}-${theme.id}`,
        ...(theme.id === "graphite" && kind !== "drawer" ? {} : { viewports: ["default"] }),
        reach: async (ctx) => {
          dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
          await applyTheme(ctx.page, theme);
          await openDemoGoal(ctx);
          const chip = ctx.page.getByTestId("goal-chip").filter({ hasText: DEMO_GOAL });
          if (kind === "lanes") {
            await ctx.page.locator('[data-testid="board-view"][data-view="goals"]').click();
            await expect(ctx.page.locator('[data-testid="board-lane"]').filter({ hasText: DEMO_GOAL })).toBeVisible({ timeout: UI_MS });
          } else {
            await chip.getByTestId("goal-chip-filter").click();
            await expect(chip).toHaveAttribute("data-active", "true", { timeout: UI_MS });
            if (kind === "drawer") {
              await chip.getByTestId("goal-chip-open").click();
              await expect(ctx.page.locator('[data-testid="card-drawer"][data-kind="goal"]')).toBeVisible({ timeout: UI_MS });
            }
          }
        },
        leave: async ({ page }) => {
          const close = page.getByTestId("drawer-close");
          if (await close.isVisible().catch(() => false)) await close.click();
          const active = page.locator('[data-testid="goal-chip"][data-active="true"] [data-testid="goal-chip-filter"]');
          if (await active.isVisible().catch(() => false)) await active.click();
          const flat = page.locator('[data-testid="board-view"][data-view="flat"]');
          if (await flat.isVisible().catch(() => false)) await flat.click();
          await dropDemoGoal(page);
          const back = dsPrevious.theme;
          dsPrevious.theme = null;
          if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
        },
      }),
    ),
  ),
  // UI 12: the demo goal's parent card at the top of Backlog (its tinted header, its subtasks), in
  // every theme; graphite at every viewport (the compact widths). Each screen deletes its goal.
  ...DS_THEMES.map(
    (theme): AuditScreen => ({
      name: `ui12-parent-${theme.id}`,
      ...(theme.id === "graphite" ? {} : { viewports: ["default"] }),
      reach: async (ctx) => {
        dsPrevious.theme ??= await ctx.page.evaluate(() => ({ id: document.documentElement.dataset.theme ?? "graphite", scheme: document.documentElement.dataset.scheme ?? "dark" }));
        await applyTheme(ctx.page, theme);
        await openDemoGoal(ctx);
        const parent = ctx.page.locator('[data-testid="board-parent-card"]').filter({ hasText: DEMO_GOAL });
        await expect(parent).toBeVisible({ timeout: UI_MS });
        await parent.scrollIntoViewIfNeeded();
      },
      leave: async ({ page }) => {
        await dropDemoGoal(page);
        const back = dsPrevious.theme;
        dsPrevious.theme = null;
        if (back !== null) await page.evaluate(({ id, scheme }) => Object.assign(document.documentElement.dataset, { theme: id, scheme }), back);
      },
    }),
  ),
];

/** ⌘, then the tab, once the panel has its data. */
async function openSettingsTab(page: Page, tab: string): Promise<void> {
  await page.keyboard.press("Meta+Comma");
  const panel = page.locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await panel.locator(`[data-testid="settings-tab"][data-tab="${tab}"]`).click();
  await expect(panel).toHaveAttribute("data-tab", tab, { timeout: UI_MS });
}

const worktreeThread = (ctx: AuditContext): string => {
  if (ctx.seed.worktreeThreadId === undefined) throw new Error("prepareWorktreeChat was not run");
  return ctx.seed.worktreeThreadId;
};

/**
 * T12's demo worktree chat (the app running): `CreateThread { worktree: true }` in the board
 * project, then an uncommitted file in its folder, so a Remove reaches the dirty dialog.
 */
export async function prepareWorktreeChat(page: Page, seed: DemoSeed, dataDir: string): Promise<void> {
  const created = await createWorktreeChatRpc(page, seed.boardProjectId, "Worktree demo");
  if (!created.ok) throw new Error(`worktree chat create failed: ${created.reason ?? created.tag}`);
  const row = worktreeOfThread(dataDir, created.id);
  if (row === undefined) throw new Error("the worktree chat has no worktree row");
  writeFileSync(join(row.path, "uncommitted-note.md"), "An uncommitted change for the audit's dirty dialog.\n");
  seed.worktreeThreadId = created.id;
}

/**
 * Puts the three live badges on the demo board (the app running): max running 2, then the
 * `hang` card (running), the `ask` card (needs approval, ask mode) and the second `hang` card
 * (queued behind them).
 */
export async function startDemoLiveBadges(page: Page, seed: DemoSeed): Promise<void> {
  const set = await rawRpc(page, "SetBoardSettings", { maxRunning: 2 });
  if (!set.ok) throw new Error(`SetBoardSettings failed: ${set.tag}`);
  const want: [string, string][] = [
    [seed.liveCardIds.running, "running"],
    [seed.liveCardIds.approval, "needs-approval"],
    [seed.liveCardIds.queued, "queued"],
  ];
  for (const [cardId, badge] of want) {
    await rpcMove(page, cardId, "in_progress", 0);
    await expect.poll(async () => (await cardDetail(page, cardId)).card.badge, { timeout: 30_000, intervals: [200] }).toBe(badge);
  }
}

/**
 * T13's two Settings states for `settings-accounts-mcp` (review M3: the line appears only after an
 * account's first turn, memory-only): one echo turn on the seeded "Work" account while the fake
 * `~/.claude.json` is valid (sharing), then a third account "Lab" whose first turn runs while the
 * file is invalid JSON (a reason); the valid file is then restored. Run once per app launch.
 */
export async function prepareMcpAccounts(page: Page, seed: DemoSeed, home: string, dataDir: string): Promise<void> {
  const projectId = seed.projectIds.comet!;
  const turn = async (accountId: string, title: string): Promise<void> => {
    const t = await createThread(page, projectId, title, { accountId });
    const turnId = await sendRpc(page, t.id, "echo-options");
    await waitTurnEnd(dataDir, t.id, turnId);
  };
  await turn(SECOND_ACCOUNT.id, "MCP sharing check (Work)");
  const lab = await rawRpc(page, "CreateAccount", { kind: "claude", name: "Lab", shareSetup: false });
  if (!lab.ok) throw new Error(`CreateAccount failed: ${lab.tag}`);
  const labId = (lab.value as { id: string }).id;
  const file = join(home, ".claude.json");
  const valid = readFileSync(file, "utf8");
  writeFileSync(file, "{ this is not json");
  try {
    await turn(labId, "MCP sharing check (Lab)");
  } finally {
    writeFileSync(file, valid);
  }
}

// ---------------------------------------------------------------- per-screen collectors

type ScreenState = { errors: PageErrors };
const states = new WeakMap<Page, ScreenState>();

/** Starts the per-screen collectors; call before reaching each screen (reduced motion already on). */
export async function beginScreen(page: Page): Promise<void> {
  let state = states.get(page);
  if (state === undefined) {
    state = { errors: await collectPageErrors(page) };
    states.set(page, state);
  }
  await state.errors.reset();
  await startAnimationRecorder(page);
  await page.evaluate(() => {
    const w = window as unknown as { __amCls?: { value: number; stop: () => void } };
    w.__amCls?.stop();
    const s = { value: 0, stop: () => undefined as void };
    const o = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) s.value += e.value;
    });
    o.observe({ type: "layout-shift", buffered: false });
    s.stop = () => o.disconnect();
    w.__amCls = s;
  });
}

// ---------------------------------------------------------------- rules

export type RuleOutput = { selector: string; severity: Severity; detail: string; rule?: string };
export type AuditRule = { id: string; run: (page: Page) => Promise<RuleOutput[]> };

async function injectAxe(page: Page): Promise<void> {
  const has = await page.evaluate(() => typeof (window as unknown as { axe?: unknown }).axe === "object");
  if (!has) await page.evaluate(readFileSync(AXE_SOURCE_PATH, "utf8"));
}

/** axe over the elements matching `include` only (e.g. the turn rail and its open preview). */
export async function axeViolations(page: Page, include: readonly string[]): Promise<{ id: string; impact: string | null; targets: string[] }[]> {
  await injectAxe(page);
  return page.evaluate(
    async ({ sel, tags }) => {
      const axe = (window as unknown as { axe: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string; impact: string | null; nodes: { target: unknown[] }[] }[] }> } }).axe;
      const r = await axe.run({ include: sel.map((s) => [s]) }, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
      return r.violations.map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.map(String).join(" ")) }));
    },
    { sel: [...include], tags: [...AXE_TAGS] },
  );
}

/**
 * A short, stable CSS path of an element (testids first), installed in the page as
 * `window.__amPath` by a string `page.evaluate` (CDP evaluate: not subject to the CSP, unlike a
 * `new Function` inside the page, which `script-src` without `unsafe-eval` refuses).
 */
const CSS_PATH_FN = `(el) => {
  const parts = [];
  let node = el;
  for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth++) {
    const id = node.getAttribute("data-testid");
    if (id) { parts.unshift('[data-testid="' + id + '"]'); break; }
    const tag = node.tagName.toLowerCase();
    const parent = node.parentElement;
    const same = parent ? Array.from(parent.children).filter((c) => c.tagName === node.tagName) : [];
    parts.unshift(same.length > 1 ? tag + ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : tag);
    node = parent;
  }
  return parts.join(" > ");
}`;

async function ensurePath(page: Page): Promise<void> {
  await page.evaluate(`window.__amPath = window.__amPath || (${CSS_PATH_FN}); true`);
}

/** `window.__amPath` typed, for use inside `page.evaluate` callbacks. */
type PathWindow = { __amPath: (el: Element) => string };

export const AUDIT_RULES: readonly AuditRule[] = [
  {
    id: "axe",
    run: async (page) => {
      await injectAxe(page);
      const violations = await page.evaluate(async (tags) => {
        const axe = (window as unknown as { axe: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string; impact: string | null; help: string; nodes: { target: unknown[] }[] }[] }> } }).axe;
        const r = await axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
        return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, targets: v.nodes.map((n) => n.target.map(String).join(" ")) }));
      }, [...AXE_TAGS]);
      return violations.flatMap((v) =>
        v.targets.map((t) => ({ rule: `axe:${v.id}`, selector: t, severity: v.impact === "serious" || v.impact === "critical" ? ("major" as const) : ("minor" as const), detail: `${v.impact ?? "unknown"}: ${v.help}` })),
      );
    },
  },
  {
    id: "overflow-clipped",
    run: async (page) =>
      page.evaluate(
        ({ slack }) => {
          const path = (window as unknown as PathWindow).__amPath;
          const out: { selector: string; severity: "major"; detail: string }[] = [];
          const doc = document.documentElement;
          if (doc.scrollWidth > doc.clientWidth + slack) out.push({ selector: "html", severity: "major", detail: `page scrolls horizontally (${doc.scrollWidth} > ${doc.clientWidth})` });
          for (const el of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
            if (el.closest(".xterm, svg, [aria-hidden='true'], .sr-only")) continue;
            const s = getComputedStyle(el);
            if (s.display === "none" || s.visibility === "hidden" || el.clientWidth <= 1) continue;
            if (!(s.overflowX === "hidden" || s.overflowX === "clip")) continue;
            if (s.textOverflow === "ellipsis") continue;
            if (el.scrollWidth > el.clientWidth + slack && (el.textContent ?? "").trim() !== "") {
              out.push({ selector: path(el), severity: "major", detail: `content clipped (${el.scrollWidth} > ${el.clientWidth})` });
            }
          }
          return out;
        },
        { slack: OVERFLOW_SLACK_PX },
      ),
  },
  {
    id: "truncated-no-name",
    run: async (page) =>
      page.evaluate(() => {
        const path = (window as unknown as PathWindow).__amPath;
        const out: { selector: string; severity: "minor"; detail: string }[] = [];
        for (const el of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
          const s = getComputedStyle(el);
          if (s.textOverflow !== "ellipsis" || el.scrollWidth <= el.clientWidth + 1 || s.display === "none") continue;
          let named = false;
          for (let n: Element | null = el, i = 0; n !== null && i < 3; n = n.parentElement, i++) {
            // Review M6: a name or a tooltip trigger, never any Radix `data-state` (collapsibles, tabs…).
            if (
              n.hasAttribute("title") ||
              n.hasAttribute("aria-label") ||
              n.hasAttribute("aria-labelledby") ||
              n.hasAttribute("aria-describedby") ||
              n.getAttribute("data-slot") === "tooltip-trigger"
            )
              named = true;
          }
          if (!named) out.push({ selector: path(el), severity: "minor", detail: "ellipsis-truncated text without a title, label or tooltip" });
        }
        return out;
      }),
  },
  {
    id: "hit-target",
    run: async (page) =>
      page.evaluate(
        ({ min }) => {
          const path = (window as unknown as PathWindow).__amPath;
          const out: { selector: string; severity: "minor"; detail: string }[] = [];
          const sel = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [tabindex]:not([tabindex="-1"])';
          for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
            if (el.closest(".xterm")) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden") continue;
            // WCAG 2.5.8's inline exception: a link inside a run of text.
            if (el.tagName === "A" && getComputedStyle(el).display === "inline") continue;
            if (r.width < min || r.height < min) out.push({ selector: path(el), severity: "minor", detail: `${Math.round(r.width)}×${Math.round(r.height)} px` });
          }
          return out;
        },
        { min: HIT_TARGET_MIN_PX },
      ),
  },
  {
    id: "focus-invisible",
    run: async (page) => {
      const out: RuleOutput[] = [];
      const seen = new Set<string>();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      for (let i = 0; i < FOCUS_TAB_STOPS; i++) {
        await page.keyboard.press("Tab");
        const f = await page.evaluate(() => {
          const path = (window as unknown as PathWindow).__amPath;
          const el = document.activeElement as HTMLElement | null;
          if (el === null || el === document.body) return null;
          if (el.closest(".xterm")) return { selector: path(el), invisible: false, xterm: true, guardSkipped: false };
          // Radix's focus guards (body edges) while a non-modal menu is open: only the walk's own
          // blur() above puts focus outside an open menu (a menu takes focus when it opens and
          // swallows Tab; a pointer-down outside closes it), so the guard is not a stop a user meets.
          // Review M2: only while no modal dialog is open (a modal's own stray guard focus, G12,
          // still counts); the board drawer is a non-modal dialog. Every skip is counted.
          const modalOpen = Array.from(document.querySelectorAll('[role="dialog"][data-state="open"]')).some((d) => d.getAttribute("aria-modal") !== "false");
          if (el.hasAttribute("data-radix-focus-guard") && !modalOpen && document.querySelector('[role="menu"][data-state="open"]') !== null) {
            return { selector: path(el), invisible: false, xterm: false, guardSkipped: true };
          }
          const s = getComputedStyle(el);
          const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
          const shadow = s.boxShadow !== "none" && s.boxShadow !== "";
          return { selector: path(el), invisible: !outline && !shadow, xterm: false, guardSkipped: false };
        });
        if (f === null) continue;
        if (f.guardSkipped) focusGuardSkips.count++;
        if (f.xterm) break;
        if (seen.has(f.selector)) break;
        seen.add(f.selector);
        if (f.invisible) out.push({ selector: f.selector, severity: "major", detail: "focused element shows no outline and no box-shadow" });
      }
      return out;
    },
  },
  {
    id: "icon-button-no-name",
    run: async (page) =>
      page.evaluate(() => {
        const path = (window as unknown as PathWindow).__amPath;
        const out: { selector: string; severity: "major"; detail: string }[] = [];
        for (const el of Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if ((el.textContent ?? "").trim() !== "") continue;
          const labelled = el.getAttribute("aria-labelledby");
          const named =
            (el.getAttribute("aria-label") ?? "").trim() !== "" ||
            (el.getAttribute("title") ?? "").trim() !== "" ||
            (labelled !== null && labelled.split(/\s+/).some((id) => (document.getElementById(id)?.textContent ?? "").trim() !== "")) ||
            el.querySelector("img[alt]:not([alt='']), svg title") !== null;
          if (!named) out.push({ selector: path(el), severity: "major", detail: "a button with no text and no accessible name" });
        }
        return out;
      }),
  },
  {
    // Desktop icons (2026-12-10, Lucide → Phosphor through `ui/icon.tsx`): every drawn icon keeps
    // its size and sits on its row. A token size (`size-icon-sm|md|lg`) renders at exactly 14, 16
    // or 20 px; any icon is a square of 8–24 px (a missing size would fall back to 1em or the SVG
    // default 300×150); no Lucide markup is left; an icon in a centred flex row is centred in it.
    id: "icon-size",
    run: async (page) =>
      page.evaluate(() => {
        const path = (window as unknown as PathWindow).__amPath;
        const out: { selector: string; severity: "major"; detail: string; rule: string }[] = [];
        const TOKEN: Record<string, number> = { "size-icon-sm": 14, "size-icon-md": 16, "size-icon-lg": 20 };
        for (const svg of Array.from(document.querySelectorAll<SVGElement>("svg.lucide"))) {
          out.push({ rule: "icon-size", selector: path(svg), severity: "major", detail: "a Lucide icon is still drawn" });
        }
        for (const svg of Array.from(document.querySelectorAll<SVGElement>('svg[data-slot="icon"]'))) {
          const r = svg.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const cs = getComputedStyle(svg);
          if (cs.visibility === "hidden" || cs.display === "none") continue;
          const name = svg.getAttribute("data-icon") ?? "?";
          // Layout size, before any rotate/scale transform (a chevron turns, its box stays).
          const w = (svg as unknown as SVGGraphicsElement & { clientWidth: number }).clientWidth || r.width;
          const h = (svg as unknown as SVGGraphicsElement & { clientHeight: number }).clientHeight || r.height;
          // A container may size its icons on purpose (`StatusBadge`'s and the drawer's agent mark's
          // `[&_svg]:size-3`): that rule beats the icon's own token, as it did for Lucide's icons.
          let sizedByAncestor = false;
          for (let a = svg.parentElement, depth = 0; a !== null && depth < 6 && !sizedByAncestor; a = a.parentElement, depth++) {
            // Not `[&_svg:not([class*='size-'])]:size-4`: that one leaves a sized icon alone.
            sizedByAncestor = Array.from(a.classList).some((c) => /svg\]:size-/.test(c) || /svg>?\]:size-/.test(c));
          }
          const token = Array.from(svg.classList).find((c) => c in TOKEN);
          if (token !== undefined && !sizedByAncestor && (Math.abs(w - TOKEN[token]!) > 0.5 || Math.abs(h - TOKEN[token]!) > 0.5)) {
            out.push({ rule: "icon-size", selector: path(svg), severity: "major", detail: `${name}: ${token} drawn at ${w.toFixed(1)}×${h.toFixed(1)}` });
            continue;
          }
          if (Math.abs(w - h) > 0.5 || w < 8 || w > 24) {
            out.push({ rule: "icon-size", selector: path(svg), severity: "major", detail: `${name}: drawn at ${w.toFixed(1)}×${h.toFixed(1)}` });
            continue;
          }
          // Alignment: only where the row centres its items and the icon is not nudged on purpose.
          const parent = svg.parentElement;
          if (parent === null || cs.position === "absolute" || cs.position === "fixed") continue;
          const pcs = getComputedStyle(parent);
          const centred = (pcs.display === "flex" || pcs.display === "inline-flex") && pcs.flexDirection.startsWith("row") && pcs.alignItems === "center";
          // A translate (the last matrix term) is a nudge too; a rotate keeps the centre.
          const ty = cs.transform === "none" ? 0 : Number(/,\s*(-?[\d.]+)\)$/.exec(cs.transform)?.[1] ?? 0);
          const nudged = parseFloat(cs.marginTop) !== 0 || parseFloat(cs.marginBottom) !== 0 || cs.alignSelf !== "auto" || cs.translate !== "none" || ty !== 0;
          if (!centred || nudged) continue;
          const p = parent.getBoundingClientRect();
          const inner = p.top + parseFloat(pcs.borderTopWidth) + parseFloat(pcs.paddingTop);
          const innerH = p.height - parseFloat(pcs.borderTopWidth) - parseFloat(pcs.borderBottomWidth) - parseFloat(pcs.paddingTop) - parseFloat(pcs.paddingBottom);
          const offset = r.top + r.height / 2 - (inner + innerH / 2);
          if (Math.abs(offset) > 1.5) {
            out.push({ rule: "icon-align", selector: path(svg), severity: "major", detail: `${name}: ${offset.toFixed(1)} px off its row's centre` });
          }
        }
        return out;
      }),
  },
  {
    // UI v2 design audit (2026-12-14): every agent, provider, tracker and plugin mark comes from
    // the shared logo set (`components/brand-logo.tsx`, `[data-brand-logo]`), never a letter tile
    // or a generic glyph. An agent chip, agent logo, board source or goal subtask owner with no
    // shared logo inside is a finding; so is a Phosphor brand stand-in (the Claude asterisk, the
    // GitHub/Figma/Apple glyphs) drawn outside the set. Runs on every audit screen, every theme.
    id: "brand-logo",
    run: async (page) =>
      page.evaluate(() => {
        const path = (window as unknown as PathWindow).__amPath;
        const out: { selector: string; severity: "major"; detail: string }[] = [];
        const shown = (el: Element) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        };
        const marks = document.querySelectorAll('[data-agent-mark], [data-agent-logo], [data-source-logo], [data-testid="parent-subtask-owner"], [data-testid="plugins-card"]');
        for (const el of Array.from(marks)) {
          if (!shown(el) || el.querySelector("[data-brand-logo]") !== null) continue;
          const what = el.getAttribute("data-agent-mark") ?? el.getAttribute("data-agent-logo") ?? el.getAttribute("data-source-logo") ?? el.getAttribute("data-testid") ?? "?";
          out.push({ selector: path(el), severity: "major", detail: `${what}: not drawn from the shared logo set` });
        }
        for (const svg of Array.from(document.querySelectorAll('svg[data-slot="icon"]'))) {
          const name = svg.getAttribute("data-icon") ?? "";
          if (!["claude", "github", "figma", "apple"].includes(name) || svg.closest("[data-brand-logo]") !== null || !shown(svg)) continue;
          out.push({ selector: path(svg), severity: "major", detail: `${name}: a generic glyph where the real logo belongs` });
        }
        return out;
      }),
  },
  {
    id: "console-or-csp",
    run: async (page) => {
      const s = states.get(page);
      if (s === undefined) return [{ selector: "console", severity: "major", detail: "beginScreen was not called: errors not collected" }];
      const lines = [...s.errors.consoleErrors(), ...s.errors.consoleCsp(), ...s.errors.pageErrors()];
      const violations = await s.errors.violations();
      // Review M7: findings carry a reason tag, a count and a hash of the normalised text, never
      // the text itself (it can hold paths); the text goes to `test-results/` (git-ignored) for T6.
      const byHash = new Map<string, { tag: string; n: number; text: string }>();
      for (const l of lines) {
        const hash = createHash("sha1").update(l.replace(/\d+/g, "#")).digest("hex").slice(0, 12);
        const tag = /Content Security Policy|Refused to/i.test(l) ? "csp-console" : "console-error";
        const prev = byHash.get(hash);
        byHash.set(hash, { tag, n: (prev?.n ?? 0) + 1, text: l });
      }
      mkdirSync(dirname(AUDIT_CONSOLE_LOG), { recursive: true });
      for (const [hash, v] of byHash) appendFileSync(AUDIT_CONSOLE_LOG, `${hash}\t${v.text}\n`);
      const out: RuleOutput[] = [...byHash].map(([hash, v]) => ({ selector: `console:${hash}`, severity: "major", detail: `${v.tag} ×${v.n} (sha1 ${hash})` }));
      if (violations > 0) out.push({ selector: "securitypolicyviolation", severity: "major", detail: `${violations} CSP violation event(s)` });
      return out;
    },
  },
  {
    id: "motion-reduced",
    run: async (page) => {
      const { started } = await stopAnimationRecorder(page);
      await startAnimationRecorder(page);
      const byTarget = new Map<string, string>();
      for (const a of started) byTarget.set(`${a.kind}:${a.target}`, `${a.name} ${a.durationMs} ms`);
      return [...byTarget].map(([selector, detail]) => ({ selector, severity: "major" as const, detail: `animation under reduced motion: ${detail}` }));
    },
  },
  {
    id: "layout-shift",
    run: async (page) => {
      const cls = await page.evaluate(() => (window as unknown as { __amCls?: { value: number } }).__amCls?.value ?? 0);
      return cls > LAYOUT_SHIFT_MAX ? [{ selector: "document", severity: "minor" as const, detail: `cumulative layout shift ${cls.toFixed(3)}` }] : [];
    },
  },
];

/** Runs every rule on the current screen; findings carry stable ids. Call after `beginScreen` + reach + screenshot. */
export async function runAudit(page: Page, screen: string, viewport: string): Promise<Finding[]> {
  await ensurePath(page);
  const out: Finding[] = [];
  for (const rule of AUDIT_RULES) {
    let rows: RuleOutput[];
    try {
      rows = await rule.run(page);
    } catch (error) {
      rows = [{ selector: `rule-error:${rule.id}`, severity: "major", detail: `the rule threw: ${String(error).slice(0, 200)}` }];
    }
    for (const r of rows) {
      const ruleId = r.rule ?? rule.id;
      out.push({ id: findingId(ruleId, screen, viewport, r.selector), rule: ruleId, severity: r.severity, screen, viewport, selector: r.selector, detail: safeDetail(r.detail), screenshot: screenshotRel(screen, viewport) });
    }
  }
  const unique = new Map(out.map((f) => [f.id, f]));
  return [...unique.values()];
}

// ---------------------------------------------------------------- manual findings

/** Evaluates one manual entry on the current screen; a failing check is a major finding. */
export async function checkManual(page: Page, entry: ManualFinding, screen: string, viewport: string): Promise<Finding | null> {
  const target = page.locator(entry.selector).first();
  const fail = (detail: string): Finding => ({
    id: findingId(`manual:${entry.id}`, screen, viewport, entry.selector),
    rule: `manual:${entry.id}`,
    severity: "major",
    screen,
    viewport,
    selector: entry.selector,
    detail: safeDetail(`${entry.check}: ${detail} (${entry.note})`),
    screenshot: screenshotRel(screen, viewport),
  });
  if ((await target.count()) === 0) return entry.check === "visible" ? fail("not found") : fail("selector matched nothing");
  switch (entry.check) {
    case "visible":
      return (await target.isVisible()) ? null : fail("not visible");
    case "hasAccessibleName": {
      const name = await target.evaluate((el) => (el.getAttribute("aria-label") ?? el.getAttribute("title") ?? el.textContent ?? "").trim());
      return name !== "" ? null : fail("no accessible name");
    }
    case "textEquals": {
      const text = ((await target.textContent()) ?? "").trim();
      return text === String(entry.value) ? null : fail(`text is “${text.slice(0, 80)}”`);
    }
    case "minSize": {
      const min = typeof entry.value === "number" ? { width: entry.value, height: entry.value } : (entry.value as { width: number; height: number });
      const b = await target.boundingBox();
      return b !== null && b.width >= min.width && b.height >= min.height ? null : fail(`box ${b === null ? "none" : `${Math.round(b.width)}×${Math.round(b.height)}`}`);
    }
    case "noOverflow": {
      const over = await target.evaluate((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
      return over ? fail("content overflows") : null;
    }
    case "contrastAtLeast": {
      const ratio = await target.evaluate((el) => {
        const parse = (c: string): number[] => (c.match(/[\d.]+/g) ?? ["0", "0", "0"]).slice(0, 3).map(Number);
        const lum = ([r, g, b]: number[]) =>
          [r!, g!, b!].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i]!, 0);
        let bg = "rgba(0, 0, 0, 0)";
        for (let n: Element | null = el; n !== null && /rgba\(.*, 0\)$|transparent/.test(bg); n = n.parentElement) bg = getComputedStyle(n).backgroundColor;
        const a = lum(parse(getComputedStyle(el).color));
        const b = lum(parse(bg));
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
      return ratio >= Number(entry.value) ? null : fail(`contrast ${ratio.toFixed(2)}`);
    }
    case "noOverlap": {
      // T6 round 1: the target's box intersects no visible element matching `value` (a selector).
      // Round 2 (R1-I1): each match's box is first clipped to the viewport and to every ancestor
      // whose overflow clips (a scrolling board column), so a card scrolled out of sight under the
      // target never counts.
      const others = String(entry.value);
      const hits = await target.evaluate((el, sel) => {
        type Box = { left: number; top: number; right: number; bottom: number };
        const meet = (p: Box, q: Box): Box => ({ left: Math.max(p.left, q.left), top: Math.max(p.top, q.top), right: Math.min(p.right, q.right), bottom: Math.min(p.bottom, q.bottom) });
        const empty = (b: Box): boolean => b.right <= b.left || b.bottom <= b.top;
        const visibleBox = (node: Element): Box => {
          let box: Box = node.getBoundingClientRect();
          box = meet(box, { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
          for (let n = node.parentElement; n !== null && !empty(box); n = n.parentElement) {
            const s = getComputedStyle(n);
            if (s.overflowX !== "visible" || s.overflowY !== "visible") box = meet(box, n.getBoundingClientRect());
          }
          return box;
        };
        const a = visibleBox(el);
        if (empty(a)) return -1;
        let n = 0;
        for (const o of Array.from(document.querySelectorAll(sel))) {
          if (o === el || el.contains(o) || o.contains(el)) continue;
          if (!empty(meet(a, visibleBox(o)))) n++;
        }
        return n;
      }, others);
      if (hits < 0) return fail("the target is not visible on screen");
      return hits === 0 ? null : fail(`covers ${hits} × ${others}`);
    }
    case "onTop": {
      // T6 round 1: the element painted at the target's centre is the target or inside it.
      // Round 2 (R1-M2): a centre outside the window fails ("off-screen"): elementFromPoint returns
      // null there, and a form pushed out of view is not on top.
      const covered = await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        if (r.width === 0 || r.height === 0 || x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return "off-screen";
        const top = document.elementFromPoint(x, y);
        if (top === null) return "off-screen";
        if (el === top || el.contains(top)) return null;
        return (top.closest("[data-testid]")?.getAttribute("data-testid") ?? top.tagName.toLowerCase()).slice(0, 60);
      });
      return covered === null ? null : fail(covered === "off-screen" ? "the centre is off-screen" : `covered by ${covered}`);
    }
    case "noRunIn": {
      // T6 round 2 (R1-M1): `value` names the heading element; the target (the body) must not repeat
      // the heading run into itself: "title title…" (today's "Reply 120 Reply 120. …"). Fails while
      // the heading element is missing. Round 3 (R2-M2): only an actual repeat fails; a body that
      // starts with the heading's words ("Summary of the change…" under "Summary", or the seed's
      // "Reply 120. This …") is legitimate.
      const res = await target.evaluate((el, sel) => {
        const heading = (el.closest('[data-testid="turn-rail-preview"]') ?? document).querySelector(sel);
        if (heading === null) return "missing";
        const title = (heading.textContent ?? "").trim();
        const body = (el.textContent ?? "").trim();
        if (title === "" || !body.startsWith(title)) return "ok";
        const rest = body.slice(title.length);
        const gap = /^\s+/.exec(rest)?.[0] ?? "";
        return gap !== "" && rest.slice(gap.length).startsWith(title) ? "run-in" : "ok";
      }, String(entry.value));
      return res === "ok" ? null : fail(res === "missing" ? `no heading element (${String(entry.value)})` : "the body repeats the heading (title title…)");
    }
    case "tabsBefore": {
      // T6 round 1 (m10): in the target's own chat panel, the target comes before the first element
      // matching `value` in DOM order, the order a forward Tab follows (no positive tabindex here).
      const order = await target.evaluate((el, sel) => {
        const scope = el.closest('[data-testid="chat-panel"]') ?? document;
        const other = scope.querySelector(sel);
        if (other === null) return "missing";
        return el.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING ? "before" : "after";
      }, String(entry.value));
      return order === "before" ? null : fail(order === "missing" ? `nothing matches ${String(entry.value)}` : `comes after ${String(entry.value)}`);
    }
    case "focusVisible": {
      await target.focus();
      const visible = await target.evaluate((el) => {
        const s = getComputedStyle(el);
        return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || (s.boxShadow !== "none" && s.boxShadow !== "");
      });
      return visible ? null : fail("no visible focus indicator");
    }
  }
}

// ---------------------------------------------------------------- self-check (Ruling P10-R19)

const SELF_CHECK_ROOT = "audit-selfcheck";
const SELF_CHECK_Z = "2147483647";
type SelfBox = { left: number; top: number; size: number; z: number };
type SelfFixture = { a?: SelfBox; b?: SelfBox; bFirst?: boolean; title?: string; body?: string };
type SelfCase = { kind: ManualCheck; fixture: SelfFixture; selector: string; value?: string; expectFail: boolean };

const selfSel = (name: string): string => `[data-testid="${SELF_CHECK_ROOT}-${name}"]`;
const FAR: SelfBox = { left: 400, top: 400, size: 80, z: 2 };
const NEAR_A: SelfBox = { left: 20, top: 20, size: 120, z: 1 };
const NEAR_B: SelfBox = { left: 40, top: 40, size: 120, z: 2 };
const SELF_TITLE = "Reply 120";
const SELF_RUN_IN = `${SELF_TITLE} ${SELF_TITLE}. This seeded reply`;

/**
 * Each manual check kind added in T6 (noOverlap, onTop, tabsBefore, noRunIn) against an inline
 * fixture that must FAIL and one that must PASS. The app state those kinds were written against is
 * gone (T7/T8/T9 fixed it), so this is what shows they are not vacuous: a kind that passes its
 * failing fixture would pass a real defect too.
 */
const SELF_CASES: readonly SelfCase[] = [
  { kind: "noOverlap", fixture: { a: NEAR_A, b: NEAR_B }, selector: selfSel("a"), value: selfSel("b"), expectFail: true },
  { kind: "noOverlap", fixture: { a: NEAR_A, b: FAR }, selector: selfSel("a"), value: selfSel("b"), expectFail: false },
  { kind: "onTop", fixture: { a: NEAR_A, b: NEAR_B }, selector: selfSel("a"), expectFail: true },
  { kind: "onTop", fixture: { a: { ...NEAR_A, z: 3 }, b: NEAR_B }, selector: selfSel("a"), expectFail: false },
  { kind: "tabsBefore", fixture: { a: NEAR_A, b: FAR, bFirst: true }, selector: selfSel("a"), value: selfSel("b"), expectFail: true },
  { kind: "tabsBefore", fixture: { a: NEAR_A, b: FAR }, selector: selfSel("a"), value: selfSel("b"), expectFail: false },
  { kind: "noRunIn", fixture: { title: SELF_TITLE, body: SELF_RUN_IN }, selector: selfSel("body"), value: selfSel("title"), expectFail: true },
  { kind: "noRunIn", fixture: { body: SELF_RUN_IN }, selector: selfSel("body"), value: selfSel("title"), expectFail: true },
  { kind: "noRunIn", fixture: { title: SELF_TITLE, body: `${SELF_TITLE}. This seeded reply` }, selector: selfSel("body"), value: selfSel("title"), expectFail: false },
];

/** Runs SELF_CASES on `page` (fixture nodes are added, then removed); returns every case it misjudged. */
export async function selfCheckManualKinds(page: Page): Promise<string[]> {
  const problems: string[] = [];
  for (const [i, c] of SELF_CASES.entries()) {
    await page.evaluate(
      ({ root, z, f }) => {
        document.querySelector(`[data-testid="${root}"]`)?.remove();
        const host = document.createElement("div");
        host.dataset.testid = root;
        host.style.cssText = `position:fixed;inset:0;z-index:${z};pointer-events:none`;
        const box = (name: string, b: { left: number; top: number; size: number; z: number }): HTMLElement => {
          const el = document.createElement("button");
          el.dataset.testid = `${root}-${name}`;
          el.textContent = name;
          el.style.cssText = `position:absolute;left:${b.left}px;top:${b.top}px;width:${b.size}px;height:${b.size}px;z-index:${b.z};background:#333;pointer-events:auto`;
          return el;
        };
        const a = f.a ? box("a", f.a) : null;
        const b = f.b ? box("b", f.b) : null;
        for (const el of f.bFirst ? [b, a] : [a, b]) if (el !== null) host.append(el);
        for (const [name, text] of [["title", f.title], ["body", f.body]] as const) {
          if (text === undefined) continue;
          const t = document.createElement("div");
          t.dataset.testid = `${root}-${name}`;
          t.textContent = text;
          host.append(t);
        }
        document.body.append(host);
      },
      { root: SELF_CHECK_ROOT, z: SELF_CHECK_Z, f: c.fixture },
    );
    const entry: ManualFinding = { id: `selfcheck-${i}`, screen: "selfcheck", selector: c.selector, check: c.kind, value: c.value, note: "self-check" };
    const res = await checkManual(page, entry, "selfcheck", "selfcheck");
    if ((res !== null) !== c.expectFail) problems.push(`${c.kind} case ${i}: expected ${c.expectFail ? "a finding" : "no finding"}, got ${res === null ? "none" : res.detail}`);
  }
  await page.evaluate((root) => document.querySelector(`[data-testid="${root}"]`)?.remove(), SELF_CHECK_ROOT);
  return problems;
}

/** Raw console/error text behind a finding's hash (git-ignored `test-results/`, never an artifact). */
export const AUDIT_CONSOLE_LOG = join(repoRoot, "e2e/test-results/phase-10-audit-console.log");

/**
 * A finding detail safe for `findings.json` (review M7): the repo root, temp roots, the real home
 * and `file://` URLs replaced by tags, cut to 200 characters.
 */
export function safeDetail(text: string): string {
  const roots: [string, string][] = [
    [repoRoot, "<repo>"],
    [tmpdir(), "<tmp>"],
    ["/private/var/folders", "<var-folders>"],
    ["/var/folders", "<var-folders>"],
    ["/private/tmp", "<tmp>"],
    [homedir(), "<home>"],
  ];
  let out = text.replace(/file:\/\/[^\s"')]+/g, "<file-url>");
  for (const [root, tag] of roots) if (root.length > 1) out = out.split(root).join(tag);
  return out.slice(0, 200);
}

export const MANUAL_FINDINGS_FILE = join(repoRoot, "e2e/fixtures/audit/manual-findings.json");
export const ACCEPTED_FILE = join(repoRoot, "e2e/fixtures/audit/accepted.json");

export function readManualFindings(): ManualFinding[] {
  const list = JSON.parse(readFileSync(MANUAL_FINDINGS_FILE, "utf8")) as ManualFinding[];
  for (const m of list) if (!(MANUAL_CHECKS as readonly string[]).includes(m.check)) throw new Error(`manual finding ${m.id}: unknown check ${m.check}`);
  return list;
}

/** `accepted.json`: `[{ id, reason }]` (T9 owns its entries; each reason cites the spec). */
export function readAccepted(): { id: string; reason: string }[] {
  return JSON.parse(readFileSync(ACCEPTED_FILE, "utf8")) as { id: string; reason: string }[];
}
