import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  activeTab,
  deleteThreadRow,
  groupCount,
  layoutRow,
  menuAccelerators,
  panelBoxes,
  panelOf,
  press,
  sendIn,
  tabCount,
  tabOf,
  waitForSavedLayout,
  writeLayoutBody,
  type Box,
  type LayoutRow,
} from "./helpers/dock";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { attachmentFiles, media } from "./helpers/media";
import { rawRpc, threadFacts } from "./helpers/observe";
import {
  FIXTURES_DIR,
  addProject,
  launchChat,
  makeGitRepo,
  realPath,
  repoName,
  serverPid,
} from "./helpers/project";
import { createReporter, PERF_TAG } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("phase-4");

const UI_TIMEOUT_MS = 10_000;
const STREAM_TIMEOUT_MS = 20_000;
const LONG_TEST_TIMEOUT_MS = 90_000;
const RECONNECT_TIMEOUT_MS = 20_000;
/** An empty dock saves nothing: how long to watch for a stray save. */
const EMPTY_SAVE_WAIT_MS = 2_000;
/** A restore must not save: how long after relaunch `updated_at` must stay put. */
const NO_SAVE_AFTER_RESTORE_MS = 2_000;
/** Debounce (500 ms) plus a save round trip, twice over. */
const LAYOUT_SAVE_TIMEOUT_MS = 5_000;
/** A layout counts as settled once `updated_at` held this long. */
const LAYOUT_QUIET_MS = 1_500;
/** The pruned layout must be re-saved within this time of the restore. */
const PRUNE_SAVE_TIMEOUT_MS = 2_000;
const DISCARD_TIMEOUT_MS = 2_000;
const SEND_SPREAD_MAX_MS = 1_000;
const SAMPLE_EVERY_MS = 250;
const SAMPLE_FOR_MS = 10_000;
const OVERLAP_MIN_SAMPLES = 3;
const MIN_PANEL_WIDTH = 300;
const BOX_TOLERANCE_PX = 4;
const SAME_LINE_PX = 1;
const SASH_DRAG_PX = 150;
const SASH_DRAG_TOLERANCE_PX = 20;
/** Text a panel shows before the respawn kill: proves the stream is under way. */
const MID_STREAM_CHARS = 40;
/** The debounce is 500 ms: a change closed within this time can only be saved by `pagehide`. */
const PAGEHIDE_RACE_MAX_MS = 400;
/**
 * Sub-pixel layout (fractional line heights, device-pixel rounding of `scrollTop`) leaves a
 * pinned-to-bottom conversation up to a couple of pixels short; 4 px is still far less than a line.
 */
const SCROLL_BOTTOM_SLACK_PX = 4;
/** Four chats side by side: the dock's narrowest panel is the `minimumWidth` (280 px). */
const FOUR_PANELS = 4;
const NARROW_PANEL_MIN_PX = 280;
/** Sub-pixel tolerance for "inside" and "does not overlap". */
const RECT_EPSILON_PX = 0.5;
const HEADING_MAX_LINES = 3;
const HEADING_MIN_SIDE_GAP_PX = 12;
/** Text with spaces, punctuation and non-ASCII: a reset or a re-fill would not reproduce it. */
const KEPT_TEXT_A = "draft for A — keep ✓ exactly, 42 chars?";
const KEPT_TEXT_DRAG = "keep me — through the drag ✓";
/** Attaching red.png after typing appends its tag (and a space) at the caret, the text's end. */
const RED_TAG = " [Image #1] ";
const LAYOUT_TOO_LARGE_CHARS = 300_000;

/** The `stream-slow.json` fixture's fixed text after `Streaming <prompt>: `. */
const LOREM =
  "Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua Ut enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo co.";
const slowReply = (prompt: string): string => `Streaming ${prompt}: ${LOREM}`;
/** The `stream-long.json` fixture: 30 paragraphs, about 4 s. */
const LONG_PARAGRAPHS = Array.from(
  { length: 30 },
  (_, i) => `Paragraph ${i + 1} of the long reply keeps going so that the conversation overflows its panel.`,
);
const INTERRUPTED_BY_RESTART = "The app restarted during this turn";
const DISCARDED_LOG = "[aftermath] layout discarded";
const READ_FAILED_LOG = "[aftermath] layout read failed";
/** The app's database file and its one layout row (the helpers keep these private). */
const DB_FILE = "aftermath.db";
const LAYOUT_ROW_ID = "main";
/** A non-numeric `version` passes SQLite but fails the server's row decode: `GetLayout` errors. */
const UNDECODABLE_VERSION = "not-a-number";
/** Well past the 500 ms save debounce and a save round trip. */
const NO_SAVE_AFTER_FAILED_READ_MS = 3_000;
const UNREADABLE_LOG = "[server] stored layout unreadable";
const CLOSE_WINDOW_ACCELERATOR = "Shift+CmdOrCtrl+W";
const FORBIDDEN_ACCELERATORS = ["Cmd+\\", "Cmd+Shift+\\", "Cmd+T", "Cmd+W", "Cmd+B", "Cmd+J"];
const EDIT_ROLES = ["undo", "redo", "cut", "copy", "paste", "selectAll"];
const PALETTE = { bg: "rgb(13, 13, 13)", sidebar: "rgb(18, 18, 18)" };
const EXPECTED_CSP = {
  "img-src": "'self' data: blob: http://127.0.0.1:*",
  "media-src": "'self' blob: http://127.0.0.1:*",
  "connect-src": "ws://127.0.0.1:*",
  "script-src": "'self'",
};

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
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

/** `launchChat` with Electron's own logging on, so renderer `console.*` lines reach the output. */
async function chatWithRendererLog(dataDir: string): Promise<Launched> {
  const launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, ELECTRON_ENABLE_LOGGING: "1" },
    { dataDir },
  );
  apps.push(launched);
  return launched;
}

function repo(): string {
  const path = makeGitRepo();
  tempDirs.push(dirname(path));
  return path;
}

function sharedDataDir(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

async function chatWithProject(
  opts: { dataDir?: string } = {},
): Promise<{ launched: Launched; page: Page; repo: string }> {
  const launched = await chat(opts);
  const path = repo();
  await addProject(launched, path);
  return { launched, page: launched.page, repo: path };
}

// ---- dock helpers local to this spec ----

const panelById = (page: Page, panelId: string): Locator =>
  page.locator(`[data-testid="chat-panel"][data-panel-id="${panelId}"]`);
const draftPanels = (page: Page): Locator =>
  page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const assistantIn = (panel: Locator): Locator => panel.getByTestId("message-assistant").last();
const inputIn = (panel: Locator): Locator => panel.getByTestId("composer-input");
const readyChipsIn = (panel: Locator): Locator =>
  panel.locator('[data-testid="attachment-chip"][data-state="ready"]');

/** The id of the one visible draft panel. */
async function onlyDraftId(page: Page): Promise<string> {
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const id = await draftPanels(page).getAttribute("data-panel-id");
  expect(id).toBeTruthy();
  return id!;
}

async function completedIn(panel: Locator, timeout = UI_TIMEOUT_MS): Promise<void> {
  await expect(panel.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
    timeout,
  });
  await expect(panel.getByTestId("turn-running")).toHaveCount(0);
}

/** Sends in a draft panel; returns the thread it became (the panel converts in place). */
async function startIn(page: Page, panelId: string, text: string): Promise<string> {
  const panel = panelById(page, panelId);
  await sendIn(panel, text);
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  return (await panel.getAttribute("data-thread-id"))!;
}

/** Sends `echo <x>` in the one visible draft and waits for the reply. */
async function echoThread(page: Page, text: string): Promise<{ threadId: string; panelId: string }> {
  const panelId = await onlyDraftId(page);
  const threadId = await startIn(page, panelId, text);
  const panel = panelOf(page, threadId);
  await expect(assistantIn(panel)).toHaveText(`You said: ${text}`, { timeout: UI_TIMEOUT_MS });
  await completedIn(panel);
  return { threadId, panelId };
}

async function closeTab(page: Page, threadId: string): Promise<void> {
  // UI v2: an inactive tab shows its close mark only while hovered.
  await tabOf(page, threadId).hover();
  await tabOf(page, threadId).getByTestId("dock-tab-close").click();
}

const activeThreadId = (page: Page): Promise<string | null> => activeTab(page).getAttribute("data-thread-id");

async function counts(page: Page): Promise<{ tabs: number; groups: number }> {
  return { tabs: await tabCount(page), groups: await groupCount(page) };
}

/** Tabs per group (thread id or `draft`), groups ordered left-to-right then top-to-bottom. */
async function groupTabs(page: Page): Promise<string[][]> {
  const groups = await page.getByTestId("dock-group").evaluateAll((markers) =>
    markers.map((m) => {
      const group = m.closest(".dv-groupview");
      if (group === null) return { x: -1, y: -1, tabs: ["<no group>"] };
      const r = group.getBoundingClientRect();
      const tabs = [...group.querySelectorAll('[data-testid="dock-tab"]')].map(
        (t) => t.getAttribute("data-thread-id") ?? "draft",
      );
      return { x: Math.round(r.x), y: Math.round(r.y), tabs };
    }),
  );
  return groups.sort((a, b) => a.x - b.x || a.y - b.y).map((g) => g.tabs);
}

const bodyNames = (row: LayoutRow | null, id: string): boolean =>
  row !== null && JSON.stringify(row.body).includes(id);
const panelCountOf = (row: LayoutRow | null): number => {
  const body = row?.body as { dockview?: { panels?: Record<string, unknown> } } | undefined;
  return Object.keys(body?.dockview?.panels ?? {}).length;
};

/** Waits until the row matches and its `updated_at` has stopped moving. */
async function settledLayout(dataDir: string, predicate: (row: LayoutRow) => boolean): Promise<LayoutRow> {
  let row = await waitForSavedLayout(dataDir, predicate, LAYOUT_SAVE_TIMEOUT_MS);
  for (;;) {
    await new Promise((r) => setTimeout(r, LAYOUT_QUIET_MS));
    const next = layoutRow(dataDir);
    if (next !== null && next.updatedAt === row.updatedAt && predicate(next)) return next;
    row = await waitForSavedLayout(dataDir, predicate, LAYOUT_SAVE_TIMEOUT_MS);
  }
}

async function attachRed(panel: Locator): Promise<void> {
  const red = media("red.png");
  await panel.getByTestId("attach-input").setInputFiles({
    name: "red.png",
    mimeType: "image/png",
    buffer: readFileSync(red),
  });
  await expect(readyChipsIn(panel)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
}

/** Drags with real pointer moves (dockview tabs are HTML5-draggable). */
async function dragVia(page: Page, from: Locator, points: { x: number; y: number }[]): Promise<void> {
  const box = (await from.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (const p of points) await page.mouse.move(p.x, p.y, { steps: 8 });
  await page.mouse.up();
}

const centerOf = (b: Box): { x: number; y: number } => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

const normaliseAccelerator = (acc: string): string =>
  acc
    .split("+")
    .map((k) => (/^(cmdorctrl|commandorcontrol|command|cmd)$/i.test(k) ? "Cmd" : k))
    .map((k) => (k.length === 1 ? k.toUpperCase() : k[0]!.toUpperCase() + k.slice(1).toLowerCase()))
    .sort()
    .join("+");

/** What a composer holds: its exact text and each tray item (name, state, preview URL). */
type ComposerState = { text: string; chips: { name: string; state: string | null; preview: string | null }[] };
async function composerStateIn(panel: Locator): Promise<ComposerState> {
  return {
    text: await inputIn(panel).inputValue(),
    chips: await panel.getByTestId("attachment-chip").evaluateAll((els) =>
      els.map((el) => ({
        // The chip's name label (its first truncating span), not the remove button's label.
        name: el.querySelector("span.truncate")?.textContent ?? "",
        state: el.getAttribute("data-state"),
        // A `blob:` URL is minted per local upload: a tray rebuilt from anywhere else differs.
        preview: el.querySelector("img")?.getAttribute("src") ?? null,
      })),
    ),
  };
}

/** Tags the composer's textarea node, so a later check can tell whether it was remounted. */
async function markComposer(panel: Locator, mark: string): Promise<void> {
  await inputIn(panel).evaluate((el, m) => {
    (el as HTMLElement & { __e2eMark?: string }).__e2eMark = m;
  }, mark);
}
const composerMark = (panel: Locator): Promise<string | null> =>
  inputIn(panel).evaluate((el) => (el as HTMLElement & { __e2eMark?: string }).__e2eMark ?? null);

/** The scroll position of the panel's conversation. */
async function scrollStateIn(panel: Locator): Promise<{ overflow: number; fromBottom: number } | null> {
  return panel.evaluate((root) => {
    for (const el of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
      const style = getComputedStyle(el);
      if (!/(auto|scroll)/.test(style.overflowY)) continue;
      if (el.scrollHeight <= el.clientHeight) continue;
      if (el.querySelector('[data-testid="message-assistant"]') === null) continue;
      return {
        overflow: el.scrollHeight - el.clientHeight,
        fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop,
      };
    }
    return null;
  });
}

// ---- tests ----

test("dock-empty-shell", async () => {
  const launched = await chat();
  const { page, dataDir } = launched;
  await expect(page.getByTestId("dock")).toBeVisible();
  await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("empty-thread").getByTestId("composer")).toBeVisible();
  expect(await groupCount(page)).toBe(0);
  // The watermark fills the empty dock's content card (the window frame): under the tab strip's
  // height, 8 px in from the dock's sides and foot, with no letterboxing inside the card.
  const dockBox = (await page.getByTestId("dock").boundingBox())!;
  const emptyBox = (await page.getByTestId("empty-thread").boundingBox())!;
  const frame = await page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    return { gap: parseFloat(css.getPropertyValue("--shell-card-gap")) || 8, strip: parseFloat(css.getPropertyValue("--tabs-strip-height")) };
  });
  expect(Math.abs(emptyBox.width - (dockBox.width - 2 * frame.gap))).toBeLessThanOrEqual(SAME_LINE_PX);
  expect(Math.abs(emptyBox.height - (dockBox.height - frame.strip - frame.gap))).toBeLessThanOrEqual(SAME_LINE_PX);
  await screenshot(page, "dock-empty-shell", "watermark");

  await page.waitForTimeout(EMPTY_SAVE_WAIT_MS);
  expect(layoutRow(dataDir)).toBeNull();

  const content = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  expect(content).toBeTruthy();
  const directives = new Map(
    content!
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...values] = d.split(/\s+/);
        return [name!, values.join(" ")] as const;
      }),
  );
  for (const [name, value] of Object.entries(EXPECTED_CSP)) expect(directives.get(name), name).toBe(value);
  const inlineScripts = await page.evaluate(() => document.querySelectorAll("script:not([src])").length);
  expect(inlineScripts).toBe(0);

  await addProject(launched, repo());
  await expect(draftPanels(page)).toHaveCount(1);
  expect(await groupCount(page)).toBe(1);
  const colours = await page.evaluate(() => {
    const bg = (sel: string) => {
      const el = document.querySelector(sel);
      return el === null ? null : getComputedStyle(el).backgroundColor;
    };
    // UI v2 (DockTabs.dc.html): the strip sits on the shell chrome, as the browser computes the token.
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--shell-chrome)";
    document.body.append(probe);
    const chrome = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { groupView: bg(".dv-groupview"), tabStrip: bg(".dv-tabs-and-actions-container"), chrome };
  });
  // The window frame: a group lies on the chrome; its panels sit in the content card below the strip.
  expect(colours.groupView).toBe(colours.chrome);
  expect(colours.tabStrip).toBe(colours.chrome);
  // Darker than the page on the default (dark) theme.
  expect(colours.tabStrip).not.toBe(PALETTE.bg);
  await screenshot(page, "dock-empty-shell", "draft-open");
  evidence("dock-empty-shell", {
    groupsWhenEmpty: 0,
    layoutRowWhenEmpty: null,
    csp: Object.fromEntries(Object.keys(EXPECTED_CSP).map((k) => [k, directives.get(k)])),
    inlineScripts,
    colours,
  });
});

test("three-chats-stream-side-by-side", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { page } = await chatWithProject();
  await onlyDraftId(page);
  await press(page, "Meta+Backslash");
  await press(page, "Meta+Backslash");
  await expect(page.getByTestId("dock-group")).toHaveCount(3);
  await expect(draftPanels(page)).toHaveCount(3);
  const drafts = await draftPanels(page).evaluateAll((els) =>
    els
      .map((el) => ({ id: el.getAttribute("data-panel-id")!, x: el.getBoundingClientRect().x }))
      .sort((a, b) => a.x - b.x),
  );
  const ids = drafts.map((d) => d.id);
  const boxes = await Promise.all(ids.map(async (id) => (await panelById(page, id).boundingBox())!));
  for (let i = 0; i < boxes.length; i++) {
    expect(Math.abs(boxes[i]!.y - boxes[0]!.y)).toBeLessThanOrEqual(SAME_LINE_PX);
    expect(boxes[i]!.width).toBeGreaterThanOrEqual(MIN_PANEL_WIDTH);
    if (i > 0) expect(boxes[i]!.x).toBeGreaterThan(boxes[i - 1]!.x);
  }
  await screenshot(page, "three-chats-stream-side-by-side", "three-groups");

  const names = ["one", "two", "three"];
  const prompts = names.map((n) => `stream-slow ${n}`);
  // Filled one by one, then sent from inside the page in one task: three sequential Playwright
  // fill+click round trips measured the host's load (2001 ms once at load average ~13), not the
  // app. The spread is the in-page time between the first and the last send click; what the test
  // proves, all three streaming at once, is the overlap window below.
  for (let i = 0; i < 3; i++) await inputIn(panelById(page, ids[i]!)).fill(prompts[i]!);
  for (const id of ids) await expect(panelById(page, id).getByTestId("composer-send")).toBeEnabled();
  const t0 = Date.now();
  const sent = await page.evaluate((panelIds) => {
    const clickedAt: number[] = [];
    for (const pid of panelIds) {
      const send = document.querySelector<HTMLButtonElement>(
        `[data-testid="chat-panel"][data-panel-id="${pid}"] [data-testid="composer-send"]`,
      );
      if (send === null || send.disabled) continue;
      send.click();
      clickedAt.push(performance.now());
    }
    return { clicked: clickedAt.length, spreadMs: clickedAt.length === 0 ? 0 : clickedAt.at(-1)! - clickedAt[0]! };
  }, ids);
  expect(sent.clicked).toBe(3);
  const spread = sent.spreadMs;
  expect(spread).toBeLessThanOrEqual(SEND_SPREAD_MAX_MS);

  type Sample = { t: number; lens: number[]; statuses: (string | null)[] };
  const samples: Sample[] = [];
  let overlapStart: number | null = null;
  let overlapEnd: number | null = null;
  let midShot = false;
  const deadline = Date.now() + SAMPLE_FOR_MS;
  while (Date.now() < deadline) {
    const now = await page.evaluate((panelIds) => {
      return panelIds.map((pid) => {
        const p = document.querySelector(`[data-testid="chat-panel"][data-panel-id="${pid}"]`);
        const tid = p?.getAttribute("data-thread-id") ?? null;
        const msgs = p?.querySelectorAll('[data-testid="message-assistant"]');
        const last = msgs === undefined || msgs.length === 0 ? null : msgs[msgs.length - 1]!;
        const row =
          tid === null ? null : document.querySelector(`[data-testid="thread-row"][data-thread-id="${tid}"]`);
        return { len: last?.textContent?.length ?? 0, status: row?.getAttribute("data-status") ?? null };
      });
    }, ids);
    samples.push({ t: Date.now() - t0, lens: now.map((n) => n.len), statuses: now.map((n) => n.status) });
    const n = samples.length;
    if (n >= OVERLAP_MIN_SAMPLES) {
      const last = samples.slice(n - OVERLAP_MIN_SAMPLES);
      const allRunning = last.every((s) => s.statuses.every((st) => st === "running"));
      const allGrew = last.slice(1).every((s, k) => s.lens.every((len, p) => len > last[k]!.lens[p]!));
      if (allRunning && allGrew) {
        overlapStart ??= last[0]!.t;
        overlapEnd = last.at(-1)!.t;
        if (!midShot) {
          midShot = true;
          await screenshot(page, "three-chats-stream-side-by-side", "mid-stream");
        }
      }
    }
    if (samples.at(-1)!.statuses.every((s) => s === "idle")) break;
    await page.waitForTimeout(SAMPLE_EVERY_MS);
  }
  expect(overlapStart, "no window where all three streamed at once").not.toBeNull();

  const threadIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const panel = panelById(page, ids[i]!);
    await expect(assistantIn(panel)).toHaveText(slowReply(prompts[i]!), { timeout: STREAM_TIMEOUT_MS });
    await completedIn(panel, STREAM_TIMEOUT_MS);
    threadIds.push((await panel.getAttribute("data-thread-id"))!);
  }
  expect(new Set(threadIds).size).toBe(3);
  await screenshot(page, "three-chats-stream-side-by-side", "all-done");
  evidence("three-chats-stream-side-by-side", {
    sendSpreadMs: spread,
    samples,
    overlapWindow: { startMs: overlapStart, endMs: overlapEnd },
    panelWidths: boxes.map((b) => Math.round(b.width)),
  });
});

test("four-chats-narrow", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { page } = await chatWithProject();
  await onlyDraftId(page);
  for (let i = 1; i < FOUR_PANELS; i++) await press(page, "Meta+Backslash");
  await expect(page.getByTestId("dock-group")).toHaveCount(FOUR_PANELS);
  await expect(draftPanels(page)).toHaveCount(FOUR_PANELS);
  // One thread among the drafts, so a thread composer and header are measured too.
  const ids = await draftPanels(page).evaluateAll((els) =>
    els
      .map((el) => ({ id: el.getAttribute("data-panel-id")!, x: el.getBoundingClientRect().x }))
      .sort((a, b) => a.x - b.x)
      .map((d) => d.id),
  );
  const threadId = await startIn(page, ids[FOUR_PANELS - 1]!, "echo narrow");
  await expect(assistantIn(panelOf(page, threadId))).toHaveText("You said: echo narrow", {
    timeout: UI_TIMEOUT_MS,
  });
  await completedIn(panelOf(page, threadId));

  const measured = await page.getByTestId("chat-panel").evaluateAll((panels, eps) => {
    type R = { left: number; right: number; top: number; bottom: number; width: number; height: number };
    const rect = (el: Element): R => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const shown = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const inside = (a: R, b: R): boolean =>
      a.left >= b.left - eps && a.right <= b.right + eps && a.top >= b.top - eps && a.bottom <= b.bottom + eps;
    const overlap = (a: R, b: R): boolean =>
      a.left < b.right - eps && b.left < a.right - eps && a.top < b.bottom - eps && b.top < a.bottom - eps;
    /** Every clipping ancestor up to (and including) `stop`: a control must fit inside each. */
    const clippedBy = (el: Element, stop: Element): string[] => {
      const out: string[] = [];
      const own = rect(el);
      for (let p = el.parentElement; p !== null; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if ((ox === "hidden" || ox === "clip" || p === stop) && !inside(own, rect(p))) {
          out.push(p.getAttribute("data-testid") ?? p.getAttribute("data-slot") ?? p.tagName.toLowerCase());
        }
        if (p === stop) break;
      }
      return out;
    };
    const CONTROLS = [
      "attach-button",
      "agent-picker",
      "agent-scripted-badge",
      // The model is part of the agent and model pill (`agent-picker`, UI v2), measured with it.
      "permission-toggle",
      "composer-send",
      "composer-stop",
    ];
    return panels.map((panel) => {
      const composer = panel.querySelector('[data-testid="composer"]')!;
      const controls = CONTROLS.flatMap((id) => {
        const el = panel.querySelector(`[data-testid="${id}"]`);
        if (el === null || !shown(el)) return [];
        return [
          {
            id,
            rect: rect(el),
            clippedBy: [
              ...(inside(rect(el), rect(composer)) ? [] : ["composer"]),
              ...clippedBy(el, panel),
            ],
            // Its own content overflows it (a label cut off, not an ellipsis by design).
            contentCut: id === "agent-picker" ? false : el.scrollWidth > el.clientWidth + 1,
          },
        ];
      });
      const overlaps: string[] = [];
      for (let i = 0; i < controls.length; i++) {
        for (let j = i + 1; j < controls.length; j++) {
          if (overlap(controls[i]!.rect, controls[j]!.rect)) overlaps.push(`${controls[i]!.id}×${controls[j]!.id}`);
        }
      }
      const panelRect = rect(panel);
      const header = panel.querySelector('[data-testid="chat-header"]')!;
      // The draft's heading (Home v2's title): an h2 since phase 10's audit (the page's one h1 is the shell's, G06).
      const h1 = panel.querySelector('[data-testid="draft-thread"] :is(h1, h2)');
      let heading: { text: string; lines: number; gapLeft: number; gapRight: number; fontPx: number; composerInside: boolean } | null = null;
      if (h1 !== null) {
        const hr = rect(h1);
        const lineHeight = Number.parseFloat(getComputedStyle(h1).lineHeight);
        heading = {
          text: (h1.textContent ?? "").trim(),
          lines: Math.round(hr.height / lineHeight),
          gapLeft: hr.left - panelRect.left,
          gapRight: panelRect.right - hr.right,
          fontPx: Number.parseFloat(getComputedStyle(h1).fontSize),
          // The new chat screen is Home v2: the composer sits inside it, under the title.
          composerInside: panel.querySelector('[data-testid="draft-thread"] [data-testid="composer"]') !== null,
        };
      }
      return {
        kind: panel.getAttribute("data-panel-kind"),
        width: Math.round(panelRect.width),
        shownControls: controls.map((c) => c.id),
        overlaps,
        clipped: controls.flatMap((c) => c.clippedBy.map((by) => `${c.id} in ${by}`)),
        contentCut: controls.filter((c) => c.contentCut).map((c) => c.id),
        // No mode badge in the header: the mode lives in the composer (unslop item 7).
        modeBadges: header.querySelectorAll('[data-testid="chat-mode-badge"]').length,
        heading,
        // The controls row under the box (UI v2): inside the composer, wrapping rather than overflowing.
        row: (() => {
          const row = panel.querySelector('[data-testid="composer-controls"]');
          if (row === null) return null;
          return {
            inComposer: inside(rect(row), rect(composer)),
            belowBox: rect(row).top >= rect(panel.querySelector(".am-composer-frame")!).bottom - 1,
            overflows: row.scrollWidth > row.clientWidth + 1,
          };
        })(),
      };
    });
  }, RECT_EPSILON_PX);

  expect(measured).toHaveLength(FOUR_PANELS);
  // The window frame: a group is at least the dock's minimum (280 px), and its panels sit in the
  // content card inside it, the card's gap in from each side (dock.css). The narrowest panel is
  // that minimum less both gaps; every control below must still fit it.
  const cardGap = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--shell-card-gap")));
  expect(cardGap, "the content card's gap (--shell-card-gap)").toBeGreaterThan(0);
  const groupWidths = await page.locator('[data-testid="dock"] .dv-groupview').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
  for (const w of groupWidths) expect(w, "a dock group is at least the dock's minimum").toBeGreaterThanOrEqual(NARROW_PANEL_MIN_PX - 1);
  for (const m of measured) {
    expect(m.width).toBeGreaterThanOrEqual(NARROW_PANEL_MIN_PX - 2 * cardGap - 1);
    for (const id of ["attach-button", "agent-picker", "permission-toggle"]) expect(m.shownControls).toContain(id);
    expect(m.shownControls.some((id) => id === "composer-send" || id === "composer-stop")).toBe(true);
    expect(m.overlaps, `overlapping controls in a ${m.width}px panel`).toEqual([]);
    expect(m.clipped, `clipped controls in a ${m.width}px panel`).toEqual([]);
    expect(m.contentCut, `cut-off labels in a ${m.width}px panel`).toEqual([]);
    expect(m.modeBadges).toBe(0);
    expect(m.row, `the controls row in a ${m.width}px panel`).toEqual({ inComposer: true, belowBox: true, overflows: false });
    if (m.kind === "draft") {
      expect(m.heading).not.toBeNull();
      expect(m.heading!.text).toBe("What should we build?");
      expect(m.heading!.composerInside).toBe(true);
      expect(m.heading!.lines).toBeLessThanOrEqual(HEADING_MAX_LINES);
      expect(m.heading!.gapLeft).toBeGreaterThanOrEqual(HEADING_MIN_SIDE_GAP_PX);
      expect(m.heading!.gapRight).toBeGreaterThanOrEqual(HEADING_MIN_SIDE_GAP_PX);
    }
  }
  expect(measured.filter((m) => m.kind === "thread")).toHaveLength(1);
  await screenshot(page, "four-chats-narrow", "four-side-by-side");
  evidence("four-chats-narrow", { panels: measured });
});

test("sidebar-opens-and-focuses", async () => {
  const { page } = await chatWithProject();
  const steps: Record<string, { tabs: number; groups: number }> = {};
  const a = (await echoThread(page, "echo a")).threadId;
  steps.afterA = await counts(page);
  await page.getByTestId("new-chat").click();
  await expect(draftPanels(page)).toHaveCount(1);
  expect(await counts(page)).toEqual({ tabs: 2, groups: 1 });
  steps.afterNewChat = await counts(page);
  await screenshot(page, "sidebar-opens-and-focuses", "draft-tab");
  const b = (await echoThread(page, "echo b")).threadId;
  expect(await counts(page)).toEqual({ tabs: 2, groups: 1 });
  steps.afterB = await counts(page);
  await screenshot(page, "sidebar-opens-and-focuses", "b-converted");

  await rowOf(page, a).click();
  await expect(tabOf(page, a)).toHaveAttribute("data-active", "true");
  await expect(activeTab(page)).toHaveCount(1);
  expect(await tabCount(page)).toBe(2);
  await expect(rowOf(page, a)).toHaveAttribute("aria-current", "true");
  await expect(rowOf(page, b)).not.toHaveAttribute("aria-current", "true");
  await expect(rowOf(page, a)).toHaveAttribute("data-open", "true");
  await expect(rowOf(page, b)).toHaveAttribute("data-open", "true");
  steps.afterClickA = await counts(page);
  await screenshot(page, "sidebar-opens-and-focuses", "a-focused");

  const projectRow = page.getByTestId("new-chat");
  await projectRow.click();
  await expect(page.getByTestId("dock-tab")).toHaveCount(3);
  await expect(activeTab(page)).not.toHaveAttribute("data-thread-id", /.+/);
  steps.afterProjectRow = await counts(page);
  await projectRow.click();
  await page.waitForTimeout(SAMPLE_EVERY_MS);
  expect(await tabCount(page)).toBe(3);
  steps.afterProjectRowAgain = await counts(page);
  await screenshot(page, "sidebar-opens-and-focuses", "project-row-draft");
  evidence("sidebar-opens-and-focuses", steps);
});

test("sidebar-project-accordion-and-new-chat", async () => {
  const { page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  // Sidebar panel v2: Recent is one flat list of chats, no foldable project rows.
  await expect(page.getByTestId("project-row")).toHaveCount(0);
  await expect(page.getByTestId("sidebar-recent")).toBeVisible();
  await expect(rowOf(page, a)).toBeVisible();
  await screenshot(page, "sidebar-project-accordion-and-new-chat", "open");
  // New chat opens a new chat in the project, its composer focused.
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("dock-tab")).toHaveCount(2);
  await expect(activeTab(page)).not.toHaveAttribute("data-thread-id", /.+/);
  await expect(page.locator('[data-testid="chat-panel"][data-panel-kind="draft"] [data-testid="composer-input"]')).toBeFocused();
});

test("untouched-new-chat-is-reused", async () => {
  const { page } = await chatWithProject();
  await echoThread(page, "echo a");
  await page.getByTestId("new-chat").click();
  const drafts = page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
  await expect(drafts).toHaveCount(1);
  const firstDraft = await drafts.getAttribute("data-panel-id");
  // Nothing written in it: another new chat (sidebar, project +, split) brings the same one back.
  await page.getByTestId("new-chat").click();
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("dock-tab")).toHaveCount(2);
  await expect(drafts).toHaveAttribute("data-panel-id", firstDraft!);
  // The reused draft takes focus, as a new one would.
  await expect(drafts.getByTestId("composer-input")).toBeFocused();
  // From the thread's tab too: the untouched draft comes to the front instead of a new one.
  await page.getByTestId("dock-tab").first().click();
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("dock-tab")).toHaveCount(2);
  await expect(drafts).toHaveAttribute("data-panel-id", firstDraft!);
  // Once something is typed it is kept: from the thread's tab, a new chat opens a fresh draft.
  await drafts.getByTestId("composer-input").fill("half a thought");
  await page.getByTestId("dock-tab").first().click();
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("dock-tab")).toHaveCount(3);
  await expect(drafts).not.toHaveAttribute("data-panel-id", firstDraft!);
});

test("composer-prompt-history", async () => {
  // ↑/↓ recall the prompts sent before, newest first, and ↓ past the newest brings the draft back.
  const { page } = await chatWithProject();
  const { threadId } = await echoThread(page, "echo first");
  const panel = panelOf(page, threadId);
  await sendIn(panel, "echo second");
  await expect(assistantIn(panel)).toHaveText("You said: echo second", { timeout: UI_TIMEOUT_MS });
  await completedIn(panel);
  const input = inputIn(panel);
  await input.click();
  await input.fill("half typed");
  const banner = panel.getByTestId("composer-history-banner");
  const position = panel.getByTestId("composer-history-position");
  await expect(banner).toHaveCount(0);
  await input.press("ArrowUp");
  await expect(input).toHaveValue("echo second");
  await expect(position).toHaveText("1/2");
  await input.press("ArrowUp");
  await expect(input).toHaveValue("echo first");
  await expect(position).toHaveText("2/2");
  // Past the oldest there is nothing more: the text stays.
  await input.press("ArrowUp");
  await expect(input).toHaveValue("echo first");
  await expect(position).toHaveText("2/2");
  await input.press("ArrowDown");
  await expect(input).toHaveValue("echo second");
  await expect(position).toHaveText("1/2");
  // ↓ past the newest: the draft is back and the banner goes.
  await input.press("ArrowDown");
  await expect(input).toHaveValue("half typed");
  await expect(banner).toHaveCount(0);
  // An edit ends the walk: the banner goes with it.
  await input.press("ArrowUp");
  await expect(banner).toBeVisible();
  await input.press("End");
  await input.pressSequentially("!");
  await expect(banner).toHaveCount(0);
  // With the caret below the first line, ↑ moves the caret, never the history.
  await input.fill("line one\nline two");
  await input.press("End");
  await input.press("ArrowUp");
  await expect(input).toHaveValue("line one\nline two");
  // The history outlives the chat: a new draft recalls it too.
  await page.getByTestId("new-chat").click();
  const draftInput = inputIn(draftPanels(page));
  await expect(draftInput).toBeFocused();
  await draftInput.press("ArrowUp");
  await expect(draftInput).toHaveValue("echo second");
});

test("file-drop-goes-to-chat-under-pointer", async () => {
  // Two chats side by side: a drag that enters A and is dropped over B attaches to B only.
  const { page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  await page.getByTestId("new-chat").click();
  const b = (await echoThread(page, "echo b")).threadId;
  await closeTab(page, b);
  await rowOf(page, b).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("dock-group")).toHaveCount(2);
  const panelA = panelOf(page, a);
  const panelB = panelOf(page, b);
  const center = async (l: Locator) => {
    const box = (await l.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const atA = await center(panelA.getByTestId("composer"));
  const atB = await center(panelB.getByTestId("composer"));
  const panelBoxB = (await panelB.boundingBox())!;
  const b64 = readFileSync(media("photo.jpg")).toString("base64");
  /** A drag event at a point, carrying the photo, on whatever element is on top there. */
  const fire = (type: string, at: { x: number; y: number }) =>
    page.evaluate(
      ({ type, at, b64 }) => {
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "photo.jpg", { type: "image/jpeg" }));
        const el = document.elementFromPoint(at.x, at.y)!;
        el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }));
      },
      { type, at, b64 },
    );
  await fire("dragenter", atA);
  const overlay = page.getByTestId("chat-drop-overlay");
  const target = page.getByTestId("chat-drop-target");
  await expect(overlay).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(overlay).toHaveCount(1);
  // Over A first: the drop target sits on A's panel.
  await fire("dragover", atA);
  await expect.poll(async () => (await target.boundingBox())?.x ?? 0).toBeLessThan(panelBoxB.x);
  // Over B, the drop target moves onto B's panel.
  await fire("dragover", atB);
  await expect.poll(async () => (await target.boundingBox())?.x ?? 0).toBeGreaterThan(panelBoxB.x);
  await expect(overlay).toHaveCSS("opacity", "1");
  await screenshot(page, "file-drop-goes-to-chat-under-pointer", "over-b");
  await fire("drop", atB);
  await expect(overlay).toHaveCount(0);
  const ready = '[data-testid="attachment-chip"][data-state="ready"]';
  await expect(panelB.locator(ready)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(panelA.getByTestId("attachment-chip")).toHaveCount(0);
  await expect(panelB.getByTestId("composer-input")).toHaveValue("[Image #1] ");
  await expect(panelA.getByTestId("composer-input")).toHaveValue("");
});

test("cmd-click-opens-split", async () => {
  const { page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  await page.getByTestId("new-chat").click();
  const b = (await echoThread(page, "echo b")).threadId;
  await closeTab(page, b);
  await expect(tabOf(page, b)).toHaveCount(0);
  await expect(rowOf(page, b)).toHaveAttribute("data-open", "false");
  await screenshot(page, "cmd-click-opens-split", "b-closed");

  await rowOf(page, b).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("dock-group")).toHaveCount(2);
  await expect(panelOf(page, b)).toBeVisible();
  const boxes = await panelBoxes(page);
  expect(boxes[b]!.x).toBeGreaterThan(boxes[a]!.x);
  await screenshot(page, "cmd-click-opens-split", "split");

  await rowOf(page, a).click({ modifiers: ["Meta"] });
  await expect(tabOf(page, a)).toHaveAttribute("data-active", "true");
  expect(await groupCount(page)).toBe(2);
  expect(await tabCount(page)).toBe(2);
  await screenshot(page, "cmd-click-opens-split", "a-focused");
});

test("same-thread-never-twice", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { page } = await chatWithProject();
  const b = (await echoThread(page, "echo b")).threadId;
  await press(page, "Meta+Backslash");
  const aPanel = await onlyDraftId(page);
  const rowsBefore = await page.getByTestId("thread-row").count();
  await sendIn(panelById(page, aPanel), "stream-slow a");
  // A's row shows up as soon as the thread exists: click it at once, inside the claim window.
  await expect(page.getByTestId("thread-row")).toHaveCount(rowsBefore + 1, { timeout: UI_TIMEOUT_MS });
  const a = await page
    .getByTestId("thread-row")
    .evaluateAll((rows, known) => rows.map((r) => r.getAttribute("data-thread-id")!).find((id) => id !== known), b);
  expect(a).toBeTruthy();
  const aRow = rowOf(page, a!);

  /** Tabs showing A: by thread id, or the draft tab A was born in while it is still claimed. */
  const tabsForA = () =>
    page.getByTestId("dock-tab").evaluateAll(
      (tabs, ids) =>
        tabs.filter((t) => t.getAttribute("data-thread-id") === ids.a || t.getAttribute("data-panel-id") === ids.panel)
          .length,
      { a: a!, panel: aPanel },
    );
  const aActive = async (): Promise<void> => {
    await expect(activeTab(page)).toHaveCount(1);
    await expect(activeTab(page)).toHaveAttribute("data-panel-id", aPanel);
  };
  const steps: { step: string; tabsForA: number; groups: number; aStatus: string | null }[] = [];
  const check = async (step: string): Promise<void> => {
    await aActive();
    const n = await tabsForA();
    expect(n, step).toBe(1);
    steps.push({ step, tabsForA: n, groups: await groupCount(page), aStatus: await aRow.getAttribute("data-status") });
    await screenshot(page, "same-thread-never-twice", step);
  };

  await aRow.click();
  await check("click-a-while-claimed");
  await rowOf(page, b).click();
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", b);
  await aRow.click();
  await check("click-a");
  await aRow.click({ modifiers: ["Meta"] });
  await check("cmd-click-a");
  await press(page, "Meta+Backslash");
  await expect(page.getByTestId("dock-group")).toHaveCount(3);
  await aRow.click();
  await check("click-a-from-new-group");
  // Every click above landed while A's first send was still streaming.
  expect(steps.every((s) => s.aStatus === "running")).toBe(true);
  await expect(assistantIn(panelOf(page, a!))).toHaveText(slowReply("stream-slow a"), { timeout: STREAM_TIMEOUT_MS });
  expect(await tabsForA()).toBe(1);
  evidence("same-thread-never-twice", steps);
});

test("composer-state-per-panel", async () => {
  const { launched, page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  await press(page, "Meta+Backslash");
  const b = (await echoThread(page, "echo b")).threadId;
  const panelA = panelOf(page, a);
  const panelB = panelOf(page, b);
  await inputIn(panelA).fill(KEPT_TEXT_A);
  await inputIn(panelB).fill("draft for B");
  await attachRed(panelA);
  await expect(panelB.getByTestId("attachment-chip")).toHaveCount(0);
  const typedA = await composerStateIn(panelA);
  expect(typedA.text).toBe(KEPT_TEXT_A + RED_TAG);
  expect(typedA.chips).toHaveLength(1);
  expect(typedA.chips[0]!.name).toBe("red.png");
  expect(typedA.chips[0]!.state).toBe("ready");
  expect(typedA.chips[0]!.preview).toMatch(/^blob:/);
  const uploadsBefore = attachmentFiles(launched.dataDir);
  expect(uploadsBefore).toHaveLength(1);
  await markComposer(panelA, "a-before-hide");
  await screenshot(page, "composer-state-per-panel", "typed");

  await sendIn(panelB, "echo b2");
  await expect(assistantIn(panelB)).toHaveText("You said: echo b2", { timeout: UI_TIMEOUT_MS });
  await completedIn(panelB);
  expect(await composerStateIn(panelA)).toEqual(typedA);
  await expect(inputIn(panelB)).toHaveValue("");
  await expect(panelB.getByTestId("attachment-chip")).toHaveCount(0);
  const bAfterSend = await composerStateIn(panelB);
  await screenshot(page, "composer-state-per-panel", "b-sent");

  // A's tab is hidden behind a new chat in the same group, then shown again.
  await tabOf(page, a).click();
  await page.getByTestId("new-chat").click();
  const c = (await echoThread(page, "echo c")).threadId;
  await expect(panelA).toHaveCount(0);
  await screenshot(page, "composer-state-per-panel", "c-over-a");
  await tabOf(page, a).click();
  await expect(inputIn(panelA)).toHaveValue(KEPT_TEXT_A + RED_TAG);
  const afterTabSwitch = await composerStateIn(panelA);
  // The same text and the same tray item (same local preview), not a rebuilt one.
  expect(afterTabSwitch).toEqual(typedA);
  // Nothing was uploaded again or discarded on the way.
  expect(attachmentFiles(launched.dataDir)).toEqual(uploadsBefore);
  const markAfterTabSwitch = await composerMark(panelA);
  const cStillOpen = (await tabOf(page, c).count()) === 1;
  expect(cStillOpen).toBe(true);
  await screenshot(page, "composer-state-per-panel", "back-to-a");

  await closeTab(page, a);
  await expect.poll(() => attachmentFiles(launched.dataDir), { timeout: DISCARD_TIMEOUT_MS }).toEqual([]);
  // Reopened, A's composer is empty: the text went with the closed tab.
  await rowOf(page, a).click();
  await expect(inputIn(panelOf(page, a))).toHaveValue("");
  await expect(panelOf(page, a).getByTestId("attachment-chip")).toHaveCount(0);
  await screenshot(page, "composer-state-per-panel", "a-closed-and-reopened");
  evidence("composer-state-per-panel", {
    typedA,
    bAfterSend,
    afterTabSwitch,
    uploadsWhileHidden: uploadsBefore.length,
    // Evidence only: the composer node survived the hide (panels stay mounted until closed).
    composerNodeKept: markAfterTabSwitch === "a-before-hide",
    pendingAfterClose: attachmentFiles(launched.dataDir).length,
    reopenedText: await inputIn(panelOf(page, a)).inputValue(),
  });
});

test("drag-tab-between-groups", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { launched, page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  await press(page, "Meta+Backslash");
  const b = (await echoThread(page, "echo b")).threadId;
  const groupsBefore = await groupCount(page);
  expect(groupsBefore).toBe(2);
  await inputIn(panelOf(page, a)).fill(KEPT_TEXT_DRAG);
  await attachRed(panelOf(page, a));
  // Switch tabs first: B active, then A again, so the drag starts from a shown-again tab.
  await tabOf(page, b).click();
  await tabOf(page, a).click();
  const beforeDrag = await composerStateIn(panelOf(page, a));
  expect(beforeDrag.text).toBe(KEPT_TEXT_DRAG + RED_TAG);
  expect(beforeDrag.chips).toHaveLength(1);
  expect(beforeDrag.chips[0]!.name).toBe("red.png");
  expect(beforeDrag.chips[0]!.state).toBe("ready");
  expect(beforeDrag.chips[0]!.preview).toMatch(/^blob:/);
  const uploadsBefore = attachmentFiles(launched.dataDir);
  expect(uploadsBefore).toHaveLength(1);
  await markComposer(panelOf(page, a), "a-before-drag");
  await screenshot(page, "drag-tab-between-groups", "before");

  const composerB = (await panelOf(page, b).getByTestId("composer").boundingBox())!;
  const panelB = (await panelOf(page, b).boundingBox())!;
  await dragVia(page, tabOf(page, a), [centerOf(composerB), centerOf(panelB)]);
  await expect(page.getByTestId("dock-group")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  expect(await tabCount(page)).toBe(2);
  const merged = await groupTabs(page);
  expect(merged).toHaveLength(1);
  expect([...merged[0]!].sort()).toEqual([a, b].sort());
  if ((await panelOf(page, a).count()) === 0) await tabOf(page, a).click();
  await expect(inputIn(panelOf(page, a))).toHaveValue(KEPT_TEXT_DRAG + RED_TAG);
  const afterMerge = await composerStateIn(panelOf(page, a));
  expect(afterMerge).toEqual(beforeDrag);
  expect(attachmentFiles(launched.dataDir)).toEqual(uploadsBefore);
  const markAfterMerge = await composerMark(panelOf(page, a));
  const groupsAfterMerge = await groupCount(page);
  await screenshot(page, "drag-tab-between-groups", "merged");

  await tabOf(page, b).click();
  await sendIn(panelOf(page, b), "stream-slow drag");
  await expect(rowOf(page, b)).toHaveAttribute("data-status", "running", { timeout: UI_TIMEOUT_MS });
  const groupBox = (await panelOf(page, b).boundingBox())!;
  const rightEdge = { x: groupBox.x + groupBox.width - 8, y: groupBox.y + groupBox.height / 2 };
  await dragVia(page, tabOf(page, b), [centerOf(groupBox), rightEdge]);
  await expect(page.getByTestId("dock-group")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  const groupsAfterSplit = await groupCount(page);
  const runningAfterSplit = await rowOf(page, b).getAttribute("data-status");
  expect(runningAfterSplit).toBe("running");
  const boxes = await panelBoxes(page);
  expect(boxes[b]!.x).toBeGreaterThan(boxes[a]?.x ?? -1);
  await screenshot(page, "drag-tab-between-groups", "split-mid-stream");
  await expect(assistantIn(panelOf(page, b))).toHaveText(slowReply("stream-slow drag"), {
    timeout: STREAM_TIMEOUT_MS,
  });
  await completedIn(panelOf(page, b), STREAM_TIMEOUT_MS);
  await expect(page.getByTestId("message-assistant").filter({ hasText: "Streaming" })).toHaveCount(1);
  // B was dragged out of A's group: A's composer still holds the same text and item.
  if ((await panelOf(page, a).count()) === 0) await tabOf(page, a).click();
  const afterSplit = await composerStateIn(panelOf(page, a));
  expect(afterSplit).toEqual(beforeDrag);
  expect(attachmentFiles(launched.dataDir)).toEqual(uploadsBefore);
  await screenshot(page, "drag-tab-between-groups", "stream-done");
  evidence("drag-tab-between-groups", {
    groupsBefore,
    groupsAfterMerge,
    groupsAfterSplit,
    beforeDrag,
    afterMerge,
    afterSplit,
    // Evidence only: the composer node survived the drag (dockview moves the same panel).
    composerNodeKept: markAfterMerge === "a-before-drag",
    bStatusAfterSplit: runningAfterSplit,
    bFinalText: await assistantIn(panelOf(page, b)).textContent(),
  });
});

test("shortcut-split-right-and-down", async () => {
  const { page, repo: path } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  const projectA = await panelOf(page, a).getByTestId("chat-project").textContent();
  expect(projectA).toBe(repoName(path));

  await press(page, "Meta+Backslash");
  await expect(draftPanels(page)).toHaveCount(1);
  const right = draftPanels(page);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null))
    .toBe("composer-input");
  expect(await right.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect(right.getByTestId("chat-project")).toHaveText(projectA!);
  const boxA = (await panelOf(page, a).boundingBox())!;
  const boxRight = (await right.boundingBox())!;
  expect(Math.abs(boxRight.y - boxA.y)).toBeLessThanOrEqual(SAME_LINE_PX);
  expect(boxRight.x).toBeGreaterThan(boxA.x);
  const rightId = (await right.getAttribute("data-panel-id"))!;
  await screenshot(page, "shortcut-split-right-and-down", "right");

  await press(page, "Meta+Shift+Backslash");
  await expect(draftPanels(page)).toHaveCount(2);
  const below = page.locator(`[data-testid="chat-panel"][data-panel-kind="draft"]:not([data-panel-id="${rightId}"])`);
  const boxRightAfter = (await panelById(page, rightId).boundingBox())!;
  const boxBelow = (await below.boundingBox())!;
  expect(Math.abs(boxBelow.x - boxRightAfter.x)).toBeLessThanOrEqual(SAME_LINE_PX);
  expect(boxBelow.y).toBeGreaterThan(boxRightAfter.y);
  expect(await below.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect(below.getByTestId("chat-project")).toHaveText(projectA!);
  expect(await groupCount(page)).toBe(3);
  await expect(page.getByTestId("chat-panel")).toHaveCount(3);
  await screenshot(page, "shortcut-split-right-and-down", "down");

  await tabOf(page, a).click();
  await press(page, "Meta+Backslash");
  await expect(page.getByTestId("chat-panel")).toHaveCount(4);
  for (const p of await page.getByTestId("chat-panel").all()) await expect(p).toBeVisible();
  expect(await groupCount(page)).toBe(4);
  // Every top bar stays one line (UI v2: 48 px, Chat.dc.html), even at a quarter width.
  const headerHeights = await page
    .getByTestId("chat-header")
    .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
  for (const h of headerHeights) expect(h).toBeLessThanOrEqual(48);
  await screenshot(page, "shortcut-split-right-and-down");
  evidence("shortcut-split-right-and-down", {
    a: boxA,
    right: boxRight,
    rightAfterDown: boxRightAfter,
    below: boxBelow,
    fourPanels: await panelBoxes(page),
    headerHeights,
  });
});

test("shortcut-new-tab-and-close", async () => {
  const launched = (await chatWithProject()).launched;
  const { page, app } = launched;
  const a = (await echoThread(page, "echo a")).threadId;
  const steps: Record<string, { tabs: number; groups: number; windows: number }> = {};
  const note = async (step: string) => {
    steps[step] = { ...(await counts(page)), windows: app.windows().length };
    await screenshot(page, "shortcut-new-tab-and-close", step);
  };
  const start = await counts(page);
  await note("start");

  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("dock-tab")).toHaveCount(start.tabs + 1);
  expect(await groupCount(page)).toBe(start.groups);
  await expect(activeTab(page)).toHaveCount(1);
  expect(await activeThreadId(page)).toBeNull();
  await expect(draftPanels(page)).toHaveCount(1);
  await note("new-tab");

  await press(page, "Meta+KeyW");
  await expect(page.getByTestId("dock-tab")).toHaveCount(start.tabs);
  await expect(tabOf(page, a)).toHaveAttribute("data-active", "true");
  await note("closed-new-tab");

  await press(page, "Meta+Backslash");
  await expect(page.getByTestId("dock-group")).toHaveCount(2);
  await note("split");
  await press(page, "Meta+KeyW");
  await expect(page.getByTestId("dock-group")).toHaveCount(1);
  await expect(page.getByTestId("dock-tab")).toHaveCount(1);
  await note("group-emptied");

  await press(page, "Meta+KeyW");
  await expect(page.getByTestId("empty-thread")).toBeVisible();
  await expect(page.getByTestId("dock-group")).toHaveCount(0);
  expect(app.windows().length).toBe(1);
  await note("last-closed");

  await press(page, "Meta+KeyW");
  await page.waitForTimeout(SAMPLE_EVERY_MS);
  await expect(page.getByTestId("empty-thread")).toBeVisible();
  expect(await counts(page)).toEqual({ tabs: 0, groups: 0 });
  expect(app.windows().length).toBe(1);
  await note("close-on-empty");
  evidence("shortcut-new-tab-and-close", steps);
});

test("shortcuts-while-typing", async () => {
  const { page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  const input = inputIn(panelOf(page, a));
  const steps: Record<string, { value: string | null; tabs: number; groups: number }> = {};
  const note = async (step: string, shot = true) => {
    const value = (await input.count()) === 1 ? await input.inputValue() : null;
    steps[step] = { value, ...(await counts(page)) };
    if (shot) await screenshot(page, "shortcuts-while-typing", step);
  };
  await input.click();
  await page.keyboard.type("hello world");
  const start = await counts(page);
  await note("typed");

  await press(page, "Meta+KeyA");
  await page.keyboard.type("x");
  await expect(input).toHaveValue("x");
  expect(await counts(page)).toEqual(start);
  await note("select-all-replaced");

  await press(page, "Meta+KeyZ");
  await expect(input).toHaveValue("hello world");
  expect(await counts(page)).toEqual(start);
  await expect(tabOf(page, a)).toHaveAttribute("data-active", "true");
  await note("undo");

  // AZERTY: the physical KeyW types `z`, so ⌘ + that key is undo, never close-tab.
  await input.evaluate((el) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyW", metaKey: true, bubbles: true, cancelable: true })),
  );
  await page.waitForTimeout(SAMPLE_EVERY_MS);
  expect(await counts(page)).toEqual(start);
  await expect(input).toHaveValue("hello world");
  await note("azerty-cmd-z");

  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("dock-tab")).toHaveCount(start.tabs + 1);
  await note("new-tab-while-typing");
  await tabOf(page, a).click();
  await expect(input).toHaveValue("hello world");
  await note("back-to-a");

  const afterBack = await counts(page);
  await input.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "t", code: "KeyT", metaKey: true, isComposing: true, bubbles: true, cancelable: true }),
    ),
  );
  await page.waitForTimeout(SAMPLE_EVERY_MS);
  expect(await counts(page)).toEqual(afterBack);
  await note("ime-cmd-t");

  for (let i = 0; i < 2; i++) {
    await input.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", code: "KeyW", metaKey: true, repeat: true, bubbles: true, cancelable: true }),
      ),
    );
  }
  await page.waitForTimeout(SAMPLE_EVERY_MS);
  expect(await counts(page)).toEqual(afterBack);
  await expect(input).toHaveValue("hello world");
  await note("repeat-cmd-w");

  // Control: the same synthetic path does reach the shortcut listener when nothing blocks it.
  // The ⌘T draft above is still untouched, so the new chat brings it to the front, not a third tab.
  await input.evaluate((el) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "t", code: "KeyT", metaKey: true, bubbles: true, cancelable: true })),
  );
  await expect(activeTab(page)).not.toHaveAttribute("data-thread-id", /.+/);
  expect(await tabCount(page)).toBe(afterBack.tabs);
  await note("synthetic-control-cmd-t");
  evidence("shortcuts-while-typing", steps);
});

test("menu-frees-dock-keys", async () => {
  const { app, page } = await chat();
  const items = await menuAccelerators(app);
  expect(items.length).toBeGreaterThan(0);
  const forbidden = new Set(FORBIDDEN_ACCELERATORS.map(normaliseAccelerator));
  const taken = items.flatMap((i) =>
    [i.accelerator, i.userAccelerator]
      .filter((acc): acc is string => acc !== null && acc !== "")
      .filter((acc) => forbidden.has(normaliseAccelerator(acc)))
      .map((acc) => `${i.label} (${i.role ?? "-"}): ${acc}`),
  );
  expect(taken).toEqual([]);
  const close = items.filter((i) => i.role?.toLowerCase() === "close");
  expect(close).toHaveLength(1);
  expect(close[0]!.accelerator).toBe(CLOSE_WINDOW_ACCELERATOR);
  const roles = new Set(items.map((i) => i.role?.toLowerCase()));
  for (const role of EDIT_ROLES) expect(roles.has(role.toLowerCase()), role).toBe(true);
  await screenshot(page, "menu-frees-dock-keys");
  evidence("menu-frees-dock-keys", { forbidden: FORBIDDEN_ACCELERATORS, taken, items });
});

test("close-running-tab-keeps-turn", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { page } = await chatWithProject();
  const draft = await onlyDraftId(page);
  const a = await startIn(page, draft, "stream-slow bg");
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "running", { timeout: UI_TIMEOUT_MS });
  await expect(assistantIn(panelOf(page, a))).toContainText("Streaming", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "close-running-tab-keeps-turn", "streaming");
  await closeTab(page, a);
  await expect(page.getByTestId("empty-thread")).toBeVisible();
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "running");
  await expect(rowOf(page, a)).toHaveAttribute("data-open", "false");
  await screenshot(page, "close-running-tab-keeps-turn", "closed-running");
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "idle", { timeout: STREAM_TIMEOUT_MS });
  await rowOf(page, a).click();
  await expect(assistantIn(panelOf(page, a))).toHaveText(slowReply("stream-slow bg"), { timeout: UI_TIMEOUT_MS });
  await completedIn(panelOf(page, a));
  await screenshot(page, "close-running-tab-keeps-turn", "reopened");
});

test("hidden-tab-catches-up", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { page } = await chatWithProject();
  const a = (await echoThread(page, "echo a")).threadId;
  await page.getByTestId("new-chat").click();
  await expect(draftPanels(page)).toHaveCount(1);
  await expect(panelOf(page, a)).toHaveCount(0);
  // The whole turn runs while A's tab is hidden: it is started over RPC, not from A's composer.
  const sent = await rawRpc(page, "SendMessage", { threadId: a, text: "stream-long" });
  expect(sent.ok).toBe(true);
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "running", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "hidden-tab-catches-up", "hidden-running");
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "idle", { timeout: STREAM_TIMEOUT_MS });
  await expect(panelOf(page, a)).toHaveCount(0);

  await tabOf(page, a).click();
  const panel = panelOf(page, a);
  await expect(panel.locator("[data-turn-state]")).toHaveCount(2);
  await completedIn(panel);
  const reply = assistantIn(panel);
  await expect(reply.locator("p")).toHaveCount(LONG_PARAGRAPHS.length);
  const squash = (s: string) => s.replace(/\s+/g, "");
  expect(squash((await reply.textContent()) ?? "")).toBe(squash(LONG_PARAGRAPHS.join("")));
  await expect(reply.getByText(LONG_PARAGRAPHS.at(-1)!)).toBeInViewport();
  let scroll: { overflow: number; fromBottom: number } | null = null;
  await expect
    .poll(
      async () => {
        scroll = await scrollStateIn(panel);
        return scroll?.fromBottom ?? Number.POSITIVE_INFINITY;
      },
      { timeout: UI_TIMEOUT_MS },
    )
    .toBeLessThanOrEqual(SCROLL_BOTTOM_SLACK_PX);
  expect(scroll!.overflow).toBeGreaterThan(0);
  await screenshot(page, "hidden-tab-catches-up", "shown");
  evidence("hidden-tab-catches-up", {
    paragraphs: await reply.locator("p").count(),
    scroll,
  });
});

test("layout-survives-restart", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const repo1 = repo();
  const repo2 = repo();
  const first = await chat({ dataDir });
  const page = first.page;
  await addProject(first, repo1);
  const a = (await echoThread(page, "echo a")).threadId;
  await addProject(first, repo2);
  const b = (await echoThread(page, "echo b")).threadId;
  await closeTab(page, b);
  await tabOf(page, a).click();
  await press(page, "Meta+Backslash");
  const topRight = await onlyDraftId(page);
  await press(page, "Meta+Shift+Backslash");
  await expect(draftPanels(page)).toHaveCount(2);
  const bottomRight = (await page
    .locator(`[data-testid="chat-panel"][data-panel-kind="draft"]:not([data-panel-id="${topRight}"])`)
    .getAttribute("data-panel-id"))!;
  const c = await startIn(page, bottomRight, "echo c");
  await expect(assistantIn(panelOf(page, c))).toHaveText("You said: echo c", { timeout: UI_TIMEOUT_MS });
  await completedIn(panelOf(page, c));
  await panelById(page, topRight).getByTestId("composer-input").click();
  await rowOf(page, b).click();
  await expect(tabOf(page, b)).toHaveAttribute("data-active", "true");
  await page.locator(`[data-testid="dock-tab"][data-panel-id="${topRight}"]`).hover();
  await page.locator(`[data-testid="dock-tab"][data-panel-id="${topRight}"]`).getByTestId("dock-tab-close").click();
  await tabOf(page, a).click();
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("dock-tab")).toHaveCount(4);
  await tabOf(page, a).click();
  expect(await groupTabs(page)).toEqual([[a, "draft"], [b], [c]]);

  // The vertical sash between A's column and the right column, dragged left.
  const aBefore = (await panelOf(page, a).boundingBox())!;
  const sash = await page.evaluate((edge) => {
    const sashes = [...document.querySelectorAll(".dv-sash")].map((s) => s.getBoundingClientRect());
    const tall = sashes.filter((r) => r.height > r.width * 4 && r.width > 0);
    tall.sort((p, q) => Math.abs(p.x - edge) - Math.abs(q.x - edge));
    const r = tall[0];
    // A quarter of the way down: the middle is where the right column's horizontal sash crosses it.
    return r === undefined ? null : { x: r.x + r.width / 2, y: r.y + r.height / 4 };
  }, aBefore.x + aBefore.width);
  expect(sash).not.toBeNull();
  await page.mouse.move(sash!.x, sash!.y);
  await page.mouse.down();
  await page.mouse.move(sash!.x - SASH_DRAG_PX, sash!.y, { steps: 10 });
  await page.mouse.up();
  const aAfterDrag = (await panelOf(page, a).boundingBox())!;
  expect(Math.abs(aBefore.width - aAfterDrag.width - SASH_DRAG_PX)).toBeLessThanOrEqual(SASH_DRAG_TOLERANCE_PX);
  await tabOf(page, b).click();
  await expect(tabOf(page, b)).toHaveAttribute("data-active", "true");

  const saved = await settledLayout(
    dataDir,
    (row) => [a, b, c].every((id) => bodyNames(row, id)) && panelCountOf(row) === 4,
  );
  const boxesBefore = await panelBoxes(page);
  const tabsBefore = await groupTabs(page);
  const activeBefore = await activeThreadId(page);
  expect(activeBefore).toBe(b);
  await screenshot(page, "layout-survives-restart", "before-close");
  await first.app.close();

  const second = await chat({ dataDir });
  const p2 = second.page;
  for (const id of [a, b, c]) await expect(panelOf(p2, id)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const restoredAt = Date.now();
  expect(await groupTabs(p2)).toEqual(tabsBefore);
  await expect(activeTab(p2)).toHaveAttribute("data-thread-id", b);
  await expect(assistantIn(panelOf(p2, a))).toHaveText("You said: echo a", { timeout: UI_TIMEOUT_MS });
  await expect(assistantIn(panelOf(p2, b))).toHaveText("You said: echo b", { timeout: UI_TIMEOUT_MS });
  await expect(assistantIn(panelOf(p2, c))).toHaveText("You said: echo c", { timeout: UI_TIMEOUT_MS });
  await expect(panelOf(p2, b).getByTestId("chat-project")).toHaveText(repoName(repo2));
  await expect(panelOf(p2, a).getByTestId("chat-project")).toHaveText(repoName(repo1));
  const boxesAfter = await panelBoxes(p2);
  expect(Object.keys(boxesAfter).sort()).toEqual(Object.keys(boxesBefore).sort());
  let maxDelta = 0;
  for (const [key, before] of Object.entries(boxesBefore)) {
    const after = boxesAfter[key]!;
    for (const k of ["x", "y", "width", "height"] as const) {
      maxDelta = Math.max(maxDelta, Math.abs(after[k] - before[k]));
    }
  }
  expect(maxDelta).toBeLessThanOrEqual(BOX_TOLERANCE_PX);
  await screenshot(p2, "layout-survives-restart", "restored");

  const waitLeft = NO_SAVE_AFTER_RESTORE_MS - (Date.now() - restoredAt);
  if (waitLeft > 0) await p2.waitForTimeout(waitLeft);
  const afterRestore = layoutRow(dataDir);
  const updatedAtUnchanged = afterRestore?.updatedAt === saved.updatedAt;
  evidence("layout-survives-restart", {
    boxesBefore,
    boxesAfter,
    maxDelta,
    tabsBefore,
    activeBefore,
    sashDraggedPx: Math.round(aBefore.width - aAfterDrag.width),
    updatedAtBefore: saved.updatedAt,
    updatedAtAfterRestore: afterRestore?.updatedAt ?? null,
    bodyChangedAfterRestore: JSON.stringify(afterRestore?.body) !== JSON.stringify(saved.body),
    updatedAtUnchanged,
  });
  expect(updatedAtUnchanged, "the layout row was rewritten right after the restore").toBe(true);
});

test("pagehide-save-reaches-server", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const first = await chat({ dataDir });
  const page = first.page;
  await addProject(first, repo());
  const a = (await echoThread(page, "echo a")).threadId;
  const saved = await settledLayout(dataDir, (row) => bodyNames(row, a) && panelCountOf(row) === 1);
  await screenshot(page, "pagehide-save-reaches-server", "saved-one-tab");

  // A new tab, then the window closes before the 500 ms debounce can save it.
  const t0 = Date.now();
  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("dock-tab")).toHaveCount(2);
  await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  const closedAfterMs = Date.now() - t0;
  expect(closedAfterMs).toBeLessThan(PAGEHIDE_RACE_MAX_MS);
  await first.app.close();
  const row = layoutRow(dataDir);
  expect(panelCountOf(row)).toBe(2);
  expect(row?.updatedAt).not.toBe(saved.updatedAt);

  const second = await chat({ dataDir });
  await expect(second.page.getByTestId("dock-tab")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(tabOf(second.page, a)).toHaveCount(1);
  await screenshot(second.page, "pagehide-save-reaches-server", "relaunched-two-tabs");
  evidence("pagehide-save-reaches-server", {
    panelsSavedBeforeChange: panelCountOf(saved),
    closedWindowAfterMs: closedAfterMs,
    panelsSavedAfterClose: panelCountOf(row),
    tabsAfterRelaunch: await tabCount(second.page),
  });
});

test("layout-restore-prunes-and-flags", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const repo1 = repo();
  const repo2 = repo();
  const storedRepo2 = realPath(repo2);
  const first = await chat({ dataDir });
  const page = first.page;
  await addProject(first, repo1);
  const a = (await echoThread(page, "echo a")).threadId;
  await press(page, "Meta+Backslash");
  const b = (await echoThread(page, "echo b")).threadId;
  await addProject(first, repo2);
  const repo2Draft = await onlyDraftId(page);
  await press(page, "Meta+Backslash");
  const c = await startIn(
    page,
    (await page
      .locator(`[data-testid="chat-panel"][data-panel-kind="draft"]:not([data-panel-id="${repo2Draft}"])`)
      .getAttribute("data-panel-id"))!,
    "echo c",
  );
  await completedIn(panelOf(page, c));
  await page.locator(`[data-testid="dock-tab"][data-panel-id="${repo2Draft}"]`).hover();
  await page.locator(`[data-testid="dock-tab"][data-panel-id="${repo2Draft}"]`).getByTestId("dock-tab-close").click();
  await expect(page.getByTestId("dock-group")).toHaveCount(3);
  const groupsBefore = await groupCount(page);
  await settledLayout(dataDir, (row) => [a, b, c].every((id) => bodyNames(row, id)) && panelCountOf(row) === 3);
  await screenshot(page, "layout-restore-prunes-and-flags", "before-close");
  await first.app.close();

  deleteThreadRow(dataDir, b);
  rmSync(repo2, { recursive: true, force: true });

  const second = await chat({ dataDir });
  const p2 = second.page;
  await expect(panelOf(p2, a)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(panelOf(p2, c)).toBeVisible();
  await expect(p2.getByTestId("dock-group")).toHaveCount(2);
  await expect(panelOf(p2, b)).toHaveCount(0);
  await expect(tabOf(p2, b)).toHaveCount(0);
  const groupsAfter = await groupCount(p2);
  await expect(assistantIn(panelOf(p2, a))).toHaveText("You said: echo a");
  await expect(assistantIn(panelOf(p2, c))).toHaveText("You said: echo c");
  await expect(panelOf(p2, c).getByTestId("chat-folder-missing")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await waitForSavedLayout(dataDir, (row) => !bodyNames(row, b) && bodyNames(row, a), PRUNE_SAVE_TIMEOUT_MS);
  await screenshot(p2, "layout-restore-prunes-and-flags", "restored");

  await sendIn(panelOf(p2, c), "echo x");
  await expect(panelOf(p2, c).getByTestId("turn-error")).toHaveText(`The session ended with an error: Project folder not found: ${storedRepo2}`, {
    timeout: UI_TIMEOUT_MS,
  });
  await screenshot(p2, "layout-restore-prunes-and-flags", "send-fails");
  evidence("layout-restore-prunes-and-flags", {
    groupsBefore,
    groupsAfter,
    prunedThread: (await tabOf(p2, b).count()) === 0,
    folderMissingShown: await panelOf(p2, c).getByTestId("chat-folder-missing").isVisible(),
    savedBodyNamesPruned: bodyNames(layoutRow(dataDir), b),
  });
});

test("layout-corrupt-falls-back", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const path = repo();
  const first = await chat({ dataDir });
  await expect(first.page.getByTestId("server-status")).toContainText("Connected", { timeout: UI_TIMEOUT_MS });
  await first.app.close();

  writeLayoutBody(dataDir, '{"version":1,"dockview":{"grid":42}}');
  const second = await chatWithRendererLog(dataDir);
  await expect(second.page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect.poll(() => second.output().includes(DISCARDED_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await expect(second.page.getByTestId("dock-group")).toHaveCount(0);
  await screenshot(second.page, "layout-corrupt-falls-back", "discarded");
  await addProject(second, path);
  await echoThread(second.page, "echo ok");
  await screenshot(second.page, "layout-corrupt-falls-back", "works");
  await second.app.close();

  writeLayoutBody(dataDir, '{"version":99,"dockview":{}}');
  const third = await chatWithRendererLog(dataDir);
  await expect(third.page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect.poll(() => third.output().includes(UNREADABLE_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await expect(third.page.getByTestId("empty-thread")).toBeVisible();
  await expect(third.page.getByTestId("dock-group")).toHaveCount(0);
  await screenshot(third.page, "layout-corrupt-falls-back", "unreadable");
  evidence("layout-corrupt-falls-back", {
    badShape: second.output().includes(DISCARDED_LOG) ? DISCARDED_LOG : null,
    badVersion: third.output().includes(UNREADABLE_LOG) ? UNREADABLE_LOG : null,
  });
});

test("layout-read-failure-keeps-saved-layout", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const first = await chat({ dataDir });
  await addProject(first, repo());
  const a = (await echoThread(first.page, "echo a")).threadId;
  await settledLayout(dataDir, (row) => bodyNames(row, a) && panelCountOf(row) === 1);
  await first.app.close();
  const saved = layoutRow(dataDir)!;
  expect(bodyNames(saved, a)).toBe(true);

  // Every GetLayout now fails on the server (a row decode defect, answered as DbError).
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.prepare("UPDATE layouts SET version = ? WHERE id = ?").run(UNDECODABLE_VERSION, LAYOUT_ROW_ID);
  } finally {
    db.close();
  }
  const broken = layoutRow(dataDir)!;
  expect(broken.version).toBe(UNDECODABLE_VERSION);

  const second = await chatWithRendererLog(dataDir);
  await expect(second.page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect.poll(() => second.output().includes(READ_FAILED_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await expect(second.page.getByTestId("dock-group")).toHaveCount(0);
  await screenshot(second.page, "layout-read-failure-keeps-saved-layout", "read-failed");
  // Neither autosave nor reconnect writes the empty dock over the stored layout.
  await second.page.waitForTimeout(NO_SAVE_AFTER_FAILED_READ_MS);
  expect(layoutRow(dataDir)).toEqual(broken);
  // Nor does `pagehide` when the window closes.
  await second.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await second.app.close();
  const afterQuit = layoutRow(dataDir);
  expect(afterQuit).toEqual(broken);

  // Positive control: once the owner changes the layout, saving works again.
  const third = await chatWithRendererLog(dataDir);
  await expect(third.page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect.poll(() => third.output().includes(READ_FAILED_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
  expect(layoutRow(dataDir)).toEqual(broken);
  await third.page.getByTestId("new-chat").click();
  await expect(draftPanels(third.page)).toHaveCount(1);
  const resaved = await waitForSavedLayout(
    dataDir,
    (row) => row.version === 1 && panelCountOf(row) === 1 && !bodyNames(row, a),
    LAYOUT_SAVE_TIMEOUT_MS,
  );
  await screenshot(third.page, "layout-read-failure-keeps-saved-layout", "owner-change-saves");
  evidence("layout-read-failure-keeps-saved-layout", {
    storedBeforeFailure: { panels: panelCountOf(saved), namesThreadA: bodyNames(saved, a) },
    readFailedLogged: READ_FAILED_LOG,
    rowUnchangedAfterIdle: true,
    rowUnchangedAfterQuit: JSON.stringify(afterQuit) === JSON.stringify(broken),
    savedAfterOwnerChange: { version: resaved.version, panels: panelCountOf(resaved) },
  });
});

test("layout-rpc-limits", async () => {
  const { launched, page } = await chatWithProject();
  await waitForSavedLayout(launched.dataDir, (row) => panelCountOf(row) === 1, LAYOUT_SAVE_TIMEOUT_MS);
  const good = await rawRpc(page, "GetLayout", {});
  expect(good.ok).toBe(true);
  expect(good.ok && good.value).toBeTruthy();

  const tooLarge = await rawRpc(page, "SaveLayout", {
    layout: { version: 1, dockview: "x".repeat(LAYOUT_TOO_LARGE_CHARS) },
  });
  expect(tooLarge).toEqual({ ok: false, tag: "LayoutTooLarge" });
  const badVersion = await rawRpc(page, "SaveLayout", { layout: { version: 2, dockview: {} } });
  expect(badVersion).toEqual({ ok: false, tag: "LayoutVersionUnsupported" });
  const after = await rawRpc(page, "GetLayout", {});
  expect(after).toEqual(good);
  const head = await rawRpc(page, "GetProjectHead", { projectId: "no-such-project" });
  expect(head).toEqual({ ok: false, tag: "NotFound" });
  await screenshot(page, "layout-rpc-limits");
  evidence("layout-rpc-limits", {
    tooLarge: tooLarge.ok ? "ok" : tooLarge.tag,
    badVersion: badVersion.ok ? "ok" : badVersion.tag,
    getLayoutUnchanged: JSON.stringify(after) === JSON.stringify(good),
    unknownProjectHead: head.ok ? "ok" : head.tag,
  });
});

test("top-bar-shows-branch", async () => {
  const { page, repo: path } = await chatWithProject();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path }).toString().trim();
  const a = (await echoThread(page, "echo a")).threadId;
  const panel = panelOf(page, a);
  const initial = git("branch", "--show-current");
  await expect(panel.getByTestId("chat-branch")).toHaveText(initial);
  await screenshot(page, "top-bar-shows-branch", "initial");

  git("checkout", "-q", "-b", "feature/dock");
  await sendIn(panel, "echo hi");
  await expect(assistantIn(panel)).toHaveText("You said: echo hi", { timeout: UI_TIMEOUT_MS });
  await completedIn(panel);
  await expect(panel.getByTestId("chat-branch")).toHaveText("feature/dock");
  await screenshot(page, "top-bar-shows-branch", "feature");

  git("checkout", "-q", "--detach");
  await sendIn(panel, "echo again");
  await expect(assistantIn(panel)).toHaveText("You said: echo again", { timeout: UI_TIMEOUT_MS });
  await completedIn(panel);
  await expect(panel.getByTestId("chat-branch")).toHaveText(/^detached @[0-9a-f]{7}$/);
  const detached = await panel.getByTestId("chat-branch").textContent();
  expect(detached).toBe(`detached @${git("rev-parse", "--short=7", "HEAD")}`);
  await screenshot(page, "top-bar-shows-branch", "detached");
  evidence("top-bar-shows-branch", { initial, feature: "feature/dock", detached });
});

test("server-respawn-with-panels", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { launched, page } = await chatWithProject();
  await onlyDraftId(page);
  await press(page, "Meta+Backslash");
  await press(page, "Meta+Backslash");
  await expect(draftPanels(page)).toHaveCount(3);
  const ids = await draftPanels(page).evaluateAll((els) =>
    els
      .map((el) => ({ id: el.getAttribute("data-panel-id")!, x: el.getBoundingClientRect().x }))
      .sort((p, q) => p.x - q.x)
      .map((p) => p.id),
  );
  const prompts = ["stream-slow r1", "stream-slow r2", "stream-slow r3"];
  for (let i = 0; i < 3; i++) await sendIn(panelById(page, ids[i]!), prompts[i]!);
  const threads: string[] = [];
  for (const id of ids) {
    const panel = panelById(page, id);
    await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
    threads.push((await panel.getAttribute("data-thread-id"))!);
    await expect
      .poll(async () => ((await assistantIn(panel).textContent()) ?? "").length, { timeout: UI_TIMEOUT_MS })
      .toBeGreaterThan(MID_STREAM_CHARS);
  }
  const pid = await serverPid(page);
  await screenshot(page, "server-respawn-with-panels", "streaming");
  process.kill(pid);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await screenshot(page, "server-respawn-with-panels", "disconnected");
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });

  const perPanel: Record<string, { turns: number; assistantMessages: number; interrupted: number; duplicates: number }> = {};
  for (let i = 0; i < 3; i++) {
    const panel = panelOf(page, threads[i]!);
    await expect(rowOf(page, threads[i]!)).toHaveAttribute("data-status", "idle", { timeout: RECONNECT_TIMEOUT_MS });
    await expect(panel.locator("[data-turn-state]")).toHaveCount(1);
    await expect(panel.getByTestId("message-assistant")).toHaveCount(1);
    const interrupted = await panel.getByTestId("turn-interrupted").count();
    expect(interrupted).toBeLessThanOrEqual(1);
    const full = slowReply(prompts[i]!);
    // A restart's marker is followed by its Retry (turn-end.ts), inside the assistant message.
    const text = ((await assistantIn(panel).textContent()) ?? "").trim().replace(/Retry$/, "");
    let streamed = text;
    if (interrupted === 1) {
      await expect(panel.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART);
      expect(text.endsWith(INTERRUPTED_BY_RESTART)).toBe(true);
      streamed = text.slice(0, -INTERRUPTED_BY_RESTART.length);
      expect(full.startsWith(streamed), `panel ${i + 1}: streamed text is not a prefix of the reply`).toBe(true);
      expect(streamed.length).toBeGreaterThan(MID_STREAM_CHARS);
    } else {
      expect(text).toBe(full);
    }
    perPanel[`panel${i + 1}`] = { turns: 1, assistantMessages: 1, interrupted, duplicates: 0 };
  }
  await screenshot(page, "server-respawn-with-panels", "recovered");

  for (const t of threads) await sendIn(panelOf(page, t), "echo after");
  for (let i = 0; i < 3; i++) {
    const panel = panelOf(page, threads[i]!);
    await expect(assistantIn(panel)).toHaveText("You said: echo after", { timeout: UI_TIMEOUT_MS });
    await completedIn(panel);
    await expect(panel.getByTestId("message-assistant")).toHaveCount(2);
    await expect(panel.locator("[data-turn-state]")).toHaveCount(2);
    const facts = threadFacts(launched.dataDir, threads[i]!);
    expect(facts.terminalsPerTurn).toEqual([1, 1]);
    perPanel[`panel${i + 1}`] = { ...perPanel[`panel${i + 1}`]!, turns: 2, assistantMessages: 2 };
  }
  await screenshot(page, "server-respawn-with-panels", "after");
  evidence("server-respawn-with-panels", { killedServerPid: pid, perPanel });
});
