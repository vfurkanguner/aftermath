import { showSidebarTab } from "./helpers/sidebar-tab";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { activeTab, panelOf, press, waitForSavedLayout, openUsageFromStatusBar } from "./helpers/dock";
import { launchApp, type Launched, makeTempRoot, removeTempRoot } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { openCdp } from "./helpers/perf";
import { addProject, FIXTURES_DIR, makeGitRepo, serverPid } from "./helpers/project";
import { openSteps } from "./helpers/steps";
import { createReporter, PERF_TAG } from "./helpers/report";
import { launchTerminalApp, terminals } from "./helpers/terminal";
import {
  addDaysTo,
  dropUsageMigration,
  explainPlans,
  localDayOf,
  localNoonIso,
  localTimeIso,
  type PlanStatement,
  rateLimitRows,
  type SeedTurn,
  seedUsageTurns,
  type Seeded,
  SMALL_SEED,
  threadUsageCounts,
  usageRows,
  writeDb,
} from "./helpers/usage";
import { perfRecord, USAGE_IDLE_FRAMES_MAX } from "./helpers/usage-perf";

/*
 * Phase 5b, Task 6: usage on the real built app (hidden windows). Footnotes, the thread total,
 * the Usage panel's exact numbers against a hand-computed seed, live updates, time zones, the
 * legacy back-fill and the privacy line. Evidence holds numbers and booleans only: no titles,
 * no paths, no model ids.
 */

const PHASE = "phase-5b";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

const UI_TIMEOUT_MS = 10_000;
const RECONNECT_TIMEOUT_MS = 20_000;
const LONG_TEST_MS = 120_000;
/** A finished turn's usage reaches an open panel within this (owner's live-update line). */
const LIVE_UPDATE_MAX_MS = 2_000;
/** The idle window with the panel open. */
const IDLE_WINDOW_MS = 5_000;
/** Past `USAGE_NOTIFY_COALESCE_MS` (250) with margin: a burst's last summary has landed. */
const COALESCE_SETTLE_MS = 1_000;
/** Three sends land within this of each other. */
const SEND_SPREAD_MAX_MS = 100;
const COST_EPSILON = 1e-9;
const USAGE_DAYS = 30;
/** A summary frame is the only usage frame that carries the server's own `queryMs`. */
const SUMMARY_FRAME_MARK = '"queryMs"';
/** Legacy history the back-fill must chew through while the panel shows `computing…`. */
const FILLER_TURNS = 20_000;
const FILLER_SPACING_MS = 1_000;
const FILLER_DAYS_AGO = 60;
const DAY_MS = 86_400_000;
const BACKFILL_TIMEOUT_MS = 90_000;
/** `sdk-rate-1`'s windowless block resets this long after the turn is sent (`{{now+15s}}`). */
const UNKNOWN_BLOCK_RESET_MS = 15_000;
/** A replayed reset time lands within this of the instant the test computed. */
const RESET_SLACK_MS = 5_000;
const MINUTE_MS = 60_000;
const TEN_MINUTES_MS = 10 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
/** Scrolled up this far (wheel) while a reply streams. */
const SCROLL_UP_PX = 1_500;
const SCROLL_UP_STEP_PX = 250;
const SETTLE_READS = 5;
const SETTLE_READ_MS = 100;
/** After the footnote appears, `scrollTop` is sampled this long. */
const AFTER_FOOTNOTE_SAMPLE_MS = 1_000;
const AFTER_FOOTNOTE_EVERY_MS = 50;
/** UI 3: a "Plan left" card with no windows yet says why. */
const NO_LIMITS_NOTE = "No limits yet. They appear after the first turn.";
const BAIT_TOKENS = 999_999;
const SANTIAGO = "America/Santiago";
/** Santiago's DST begins at 00:00 on 2026-09-06: that midnight never happens on a wall clock. */
const SANTIAGO_SKIPPED_MIDNIGHT_EVE = "2026-09-05";
const BEFORE_MIDNIGHT = { h: 23, m: 59, s: 50 } as const;
const MIDNIGHT_RUN_MS = 15_000;
const BUNDLE_DIRS = ["packages/server/dist", "apps/web/dist", "apps/desktop/dist"];
const TRANSCRIPT_PATTERN = /\.claude\/projects|\.jsonl/g;
/**
 * The allowed hits. Shiki's bundled TextMate grammar names an embedded-JSONL scope
 * (`meta.embedded.block.jsonl`): a syntax-highlighting scope name, not a path. And moving a chat to
 * another account (`chat/session-move.ts`) copies the CLI's session files across by name, unread,
 * and thread move (`chat/session-bundle.ts`) rewrites only each line's `cwd`: neither reads usage.
 * Both name the extension through contracts' one constant (`thread-move.ts`), the allowed line.
 */
const GRAMMAR_SCOPE = "meta.embedded.block.jsonl";
const SESSION_MOVE_EXT = 'var TRANSCRIPT_EXT = ".jsonl";';
const ALLOWED_MENTIONS = [GRAMMAR_SCOPE, SESSION_MOVE_EXT];

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];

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
    for (const root of tempRoots) removeTempRoot(root);
  } finally {
    apps = [];
    tempDirs = [];
    tempRoots = [];
  }
});
test.afterAll(() => writeReport());

// ---- helpers ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scriptedEnv = (extra: Record<string, string> = {}) => ({
  AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
  ...extra,
});

function repo(): string {
  const r = makeGitRepo();
  tempDirs.push(dirname(r));
  return r;
}

/** A data dir in a tracked temp root (removed after the test). */
function dataRoot(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

async function launch(dataDir?: string, env: Record<string, string> = {}): Promise<Launched> {
  const launched = await launchApp(scriptedEnv(env), dataDir === undefined ? {} : { dataDir });
  apps.push(launched);
  await connected(launched.page);
  return launched;
}

async function connected(page: Page): Promise<void> {
  await expect(page.getByTestId("server-status")).toContainText("Connected", { timeout: RECONNECT_TIMEOUT_MS });
}

/** Closes an app launched on a kept data dir (its dir survives). */
async function closeApp(launched: Launched): Promise<void> {
  await launched.app.close();
  apps = apps.filter((a) => a !== launched);
}

/** The renderer's own zone and local day. */
const rendererDay = (page: Page): Promise<{ tz: string; endDay: string }> =>
  page.evaluate(() => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const endDay = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(Date.now());
    return { tz, endDay };
  });

/**
 * Launch once (migrations run), read the renderer's zone and day, close, seed, relaunch on the
 * same data dir. `before` runs on the closed database before the relaunch.
 */
async function seededApp(
  rows: (tz: string, endDay: string) => SeedTurn[],
  opts: { env?: Record<string, string>; endDay?: string; before?: (dataDir: string) => void } = {},
): Promise<{ launched: Launched; page: Page; seeded: Seeded; tz: string; endDay: string; dataDir: string }> {
  const dataDir = dataRoot();
  const first = await launch(dataDir, opts.env);
  const day = await rendererDay(first.page);
  await closeApp(first);
  const endDay = opts.endDay ?? day.endDay;
  const seeded = seedUsageTurns(dataDir, rows(day.tz, endDay));
  opts.before?.(dataDir);
  const launched = await launch(dataDir, opts.env);
  return { launched, page: launched.page, seeded, tz: day.tz, endDay, dataDir };
}

/** A fresh app with one git repo added (its draft open). */
async function chatApp(dataDir?: string): Promise<{ launched: Launched; page: Page }> {
  const launched = await launch(dataDir);
  await addProject(launched, repo());
  return { launched, page: launched.page };
}

const draftPanels = (page: Page): Locator =>
  page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
const panelById = (page: Page, panelId: string): Locator =>
  page.locator(`[data-testid="chat-panel"][data-panel-id="${panelId}"]`);

/** Sends in `panel` and returns the thread id the panel shows once the send converts it. */
async function sendAndWait(panel: Locator, text: string, footnotes: number): Promise<void> {
  await panel.getByTestId("composer-input").fill(text);
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("turn-usage")).toHaveCount(footnotes, { timeout: UI_TIMEOUT_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
}

/** The first draft's id, sent once with `text`; returns the chat panel locator and thread id. */
async function firstTurn(page: Page, text: string): Promise<{ chat: Locator; threadId: string }> {
  const panelId = (await draftPanels(page).first().getAttribute("data-panel-id"))!;
  const panel = panelById(page, panelId);
  await sendAndWait(panel, text, 1);
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  const threadId = (await panel.getAttribute("data-thread-id"))!;
  return { chat: panelOf(page, threadId), threadId };
}

const usagePanel = (page: Page): Locator => page.getByTestId("usage-panel");
const tile = (page: Page, range: string): Locator =>
  page.locator(`[data-testid="usage-tile"][data-range="${range}"]`);
const tileValue = (page: Page, range: string): Locator => tile(page, range).locator("[data-value]");
const tileSub = (page: Page, range: string): Locator => tile(page, range).locator("[data-sub]");
const cacheValue = (page: Page): Locator => page.getByTestId("usage-cache").locator("[data-value]");
const bars = (page: Page): Locator => page.getByTestId("usage-chart-bar");
const barOf = (page: Page, day: string): Locator =>
  page.locator(`[data-testid="usage-chart-bar"][data-day="${day}"]`);

async function openUsageReady(page: Page): Promise<void> {
  await openUsageFromStatusBar(page);
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
}

type ListRow = { label: string; sub: string | null; tokens: string; cost: string };

/** A breakdown list's rows, in order: label, muted sub, tokens, cost. */
function listRows(list: Locator): Promise<ListRow[]> {
  return list.evaluate((root) =>
    [...root.children].slice(1).map((row) => {
      const spans = [...row.querySelectorAll("span")];
      // UI v3: a row may lead with its provider's logo; the label is the `data-label` span.
      const labelSpan = row.querySelector("[data-label]") ?? spans[0]!;
      const sub = labelSpan.querySelector("span");
      return {
        label: labelSpan.childNodes[0]?.textContent ?? "",
        sub: sub?.textContent ?? null,
        tokens: spans.at(-2)?.textContent ?? "",
        cost: spans.at(-1)?.textContent ?? "",
      };
    }),
  );
}

type Bar = { day: string; cost: string | null; partial: string | null; tokens: string | null };

const readBars = (page: Page): Promise<Bar[]> =>
  bars(page).evaluateAll((els) =>
    els.map((el) => ({
      day: el.getAttribute("data-day") ?? "",
      cost: el.getAttribute("data-cost"),
      partial: el.getAttribute("data-cost-partial"),
      tokens: el.getAttribute("data-tokens"),
    })),
  );

const readTable = (page: Page): Promise<string[][]> =>
  page
    .getByTestId("usage-chart-table")
    .locator("tbody tr")
    .evaluateAll((rows) => rows.map((r) => [...r.children].map((c) => c.textContent ?? "")));

const dayLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const formatDayLabel = (day: string): string => dayLabel.format(new Date(`${day}T00:00:00Z`));

/** The footnote detail as `<label> <value>` lines. */
const detailLines = (chat: Locator): Promise<string[]> =>
  chat
    .getByTestId("turn-usage-detail")
    .locator(":scope > div")
    .evaluateAll((divs) =>
      divs.map((d) => `${d.querySelector("dt")?.textContent ?? ""} ${d.querySelector("dd")?.textContent ?? ""}`),
    );

/** The log's scroll element (`StickToBottom.Content`'s outer div, the log's first child). */
const logTop = (panel: Locator): Promise<number> =>
  panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')?.firstElementChild;
    if (!(el instanceof HTMLElement)) throw new Error("no log scroll element");
    return el.scrollTop;
  });

async function settledTop(panel: Locator): Promise<number> {
  const deadline = Date.now() + UI_TIMEOUT_MS;
  let last = await logTop(panel);
  let same = 0;
  while (same < SETTLE_READS) {
    if (Date.now() > deadline) throw new Error("scroll position never settled");
    await sleep(SETTLE_READ_MS);
    const top = await logTop(panel);
    same = top === last ? same + 1 : 0;
    last = top;
  }
  return last;
}

/*
 * A subagent's steps (Claude's `Agent` call, SDK frames with `parent_tool_use_id`) belong to that
 * call: the turn shows one row for it, which opens it in the side panel with its own text and tools
 * and its report last; the grouping comes back the same from the stored events after a reload.
 */
test("subagent-steps-grouped", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page } = await chatApp();
  const { chat } = await firstTurn(page, "sdk-subagent");
  const assistant = chat.getByTestId("message-assistant").last();
  const check = async () => {
    // Finished: one line over the main agent's answer, the subagent's text out of the way.
    const fold = assistant.getByTestId("sub-threads-toggle");
    await expect(fold).toHaveText(/^1 thread, done/, { timeout: UI_TIMEOUT_MS });
    await expect(assistant).toContainText("The subagent found a.txt.");
    await openSteps(assistant);
    await expect(assistant).toContainText("I'll ask a subagent to look.");
    // Every tool row of the turn is the subagent's (its two), none of the turn's own.
    await expect(assistant.getByTestId("tool-row")).toHaveCount(0);
    await fold.click();
    const group = assistant.getByTestId("subagent-group");
    await expect(group).toHaveCount(1);
    await expect(group).toHaveAttribute("data-run-state", "done");
    await expect(group.getByTestId("sub-thread-open")).toHaveText("Find the config file");
    await expect(group.getByTestId("sub-thread-state")).toHaveText("Done");
    await expect(group.getByTestId("sub-thread-note")).toHaveText("Found a.txt: it holds the config.");
    await expect(page.getByText("Listing the folder first.")).toHaveCount(0);
    await group.getByTestId("sub-thread-open").click();
    const side = page.getByTestId("subagent-page");
    await expect(side.getByTestId("tool-row")).toHaveCount(2);
    await expect(side.getByTestId("subagent-prompt")).toHaveText("Look for the project's config file and report its name.");
    await expect(side.getByTestId("subagent-report")).toContainText("a.txt: it holds the config.");
    // The subagent's text keeps its place before that message's tool call.
    const order = await side.evaluate((el) => {
      const text = el.textContent ?? "";
      return [text.indexOf("Listing the folder first."), text.indexOf("Listed files")];
    });
    expect(order[0]).toBeGreaterThanOrEqual(0);
    expect(order[0]).toBeLessThan(order[1]!);
  };
  await check();
  // The open animation settles before the picture.
  await page.waitForTimeout(400);
  await screenshot(page, "subagent-steps-grouped", "open");
  // Replayed from the stored events (the fast delta path and the compaction): the same grouping.
  await page.reload();
  await expect(page.getByTestId("message-assistant").last()).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await check();
  evidence("subagent-steps-grouped", { group: "Find the config file", steps: 2, survivesReload: true });
});

test("subagent-shown-in-sidebar", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "subagent-shown-in-sidebar";
  const { page } = await chatApp();
  const panelId = (await draftPanels(page).first().getAttribute("data-panel-id"))!;
  const panel = panelById(page, panelId);
  // Each tool call is held 2.5 s: the subagent's call, then its own two.
  await panel.getByTestId("composer-input").fill("sdk-subagent-held");
  await panel.getByTestId("composer-send").click();
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  const threadId = (await panel.getAttribute("data-thread-id"))!;
  const lines = page.locator(`[data-testid="thread-subagents"][data-thread-id="${threadId}"]`);
  const line = lines.getByTestId("thread-subagent");
  // While it works: one line under its chat, with a spinner, in the chat as well.
  await expect(line).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(line).toHaveAttribute("data-state", "running");
  await expect(line).toHaveText("Find the config file");
  await expect(panel.getByTestId("subagent-group")).toHaveAttribute("data-run-state", "running");
  // A running line has its own Stop (a background subagent outlives the turn's Stop): hidden
  // until the line is hovered.
  const stop = lines.getByTestId("thread-subagent-stop");
  await expect(stop).toHaveCount(1);
  await expect(stop).toHaveAttribute("aria-label", "Stop subagent: Find the config file");
  // Its glyph: the filled Phosphor stop square, decorative (the button carries the name).
  const stopGlyph = stop.locator('svg[data-slot="icon"]');
  await expect(stopGlyph).toHaveAttribute("data-icon", "stop");
  await expect(stopGlyph).toHaveAttribute("aria-hidden", "true");
  await expect(stop.locator("svg.lucide")).toHaveCount(0);
  await expect(stop).toHaveCSS("opacity", "0");
  await line.hover();
  await expect(stop).toHaveCSS("opacity", "1");
  await page.mouse.move(0, 0);
  const row = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
  const below = await row.evaluate((r, l) => {
    const el = document.querySelector(l);
    return el !== null && r.getBoundingClientRect().bottom <= el.getBoundingClientRect().top + 1;
  }, `[data-testid="thread-subagents"][data-thread-id="${threadId}"]`);
  expect(below, "the lines sit under the chat's row").toBe(true);
  await screenshot(page, t, "running");
  // From here on: whether the line folded away (it is drawn leaving before it is gone).
  await page.evaluate(() => {
    const w = window as unknown as { __subagentLeft?: boolean };
    w.__subagentLeft = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="thread-subagent"][data-leaving="true"]') !== null) w.__subagentLeft = true;
    }).observe(document.body, { subtree: true, attributes: true, childList: true, attributeFilter: ["data-leaving"] });
  });
  // The turn ends: the lines go with it, animated (the chat keeps the group).
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: LONG_TEST_MS });
  await expect(lines).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  expect(
    await page.evaluate(() => (window as unknown as { __subagentLeft: boolean }).__subagentLeft),
    "the line folded away before it was removed",
  ).toBe(true);
  await panel.getByTestId("sub-threads-toggle").click();
  await expect(panel.getByTestId("subagent-group")).toHaveAttribute("data-run-state", "done");
  await screenshot(page, t, "ended");
  evidence(t, { threadId, runningLine: "Find the config file", clearedAfterTurn: true });
});

/** WebSocket frames received by the renderer: all, and usage summaries only. */
async function frameCounter(page: Page) {
  const cdp = await openCdp(page);
  let all = 0;
  let summaries = 0;
  const onFrame = (e: { response: { payloadData: string } }): void => {
    all++;
    if (e.response.payloadData.includes(SUMMARY_FRAME_MARK)) summaries++;
  };
  cdp.on("Network.webSocketFrameReceived", onFrame);
  return {
    read: () => ({ all, summaries }),
    reset: () => {
      all = 0;
      summaries = 0;
    },
    off: async () => {
      cdp.off("Network.webSocketFrameReceived", onFrame);
      await cdp.detach().catch(() => undefined);
    },
  };
}

const close = (a: number, b: number): boolean => Math.abs(a - b) < COST_EPSILON;

// ---- tests ----

test("footnote-shows-turn-usage", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page } = await chatApp();
  const { chat } = await firstTurn(page, "usage-basic");
  const footnote = chat.getByTestId("turn-usage");
  await expect(footnote).toHaveAttribute("title", "1.5k tokens · $0.01 · 4.2s · 75% cached");
  await expect(chat.getByTestId("message-assistant").getByTestId("turn-usage")).toHaveCount(0);
  await expect(footnote).toHaveAttribute("aria-expanded", "false");
  await screenshot(page, "footnote-shows-turn-usage", "collapsed");

  await footnote.click();
  await expect(footnote).toHaveAttribute("aria-expanded", "true");
  await expect(chat.getByTestId("turn-usage-detail")).toBeVisible();
  expect(await detailLines(chat)).toEqual([
    "Input 1,200",
    "Cache read 900",
    "Cache write 100",
    "Output 345",
    "Cost $0.0123",
    "Duration 4.2s",
    "Model claude-sonnet-4-6",
  ]);
  await screenshot(page, "footnote-shows-turn-usage", "expanded");

  await footnote.focus();
  await page.keyboard.press("Enter");
  await expect(footnote).toHaveAttribute("aria-expanded", "false");
  await expect(chat.getByTestId("turn-usage-detail")).toHaveCount(0);
  await screenshot(page, "footnote-shows-turn-usage", "collapsed-by-enter");

  // Carry-over M3: the footnote lands at the end of each turn, and a reader who scrolled up
  // does not move when it does. Two long replies give the log room to scroll.
  for (const [i, text] of ["stream-long one", "stream-long two"].entries()) {
    await sendAndWait(chat, text, i + 2);
  }
  const turns = chat.locator("[data-turn-state]");
  await expect(turns).toHaveCount(3);
  for (let i = 0; i < 3; i++) await expect(turns.nth(i).getByTestId("turn-usage")).toHaveCount(1);

  await chat.getByTestId("composer-input").fill("stream-slow scrolled");
  await chat.getByTestId("composer-send").click();
  await expect(chat.getByTestId("turn-running")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const log = (await chat.locator('[role="log"]').boundingBox())!;
  await page.mouse.move(log.x + log.width / 2, log.y + log.height / 2);
  for (let moved = 0; moved < SCROLL_UP_PX; moved += SCROLL_UP_STEP_PX) await page.mouse.wheel(0, -SCROLL_UP_STEP_PX);
  const top = await settledTop(chat);
  // The measured turn is still running: its footnote is not there yet.
  expect(await chat.getByTestId("turn-usage").count()).toBe(3);
  expect(await chat.getByTestId("turn-running").count()).toBe(1);
  await screenshot(page, "footnote-shows-turn-usage", "scrolled-up");
  await expect(chat.getByTestId("turn-usage")).toHaveCount(4, { timeout: UI_TIMEOUT_MS * 2 });
  const samples: number[] = [];
  for (let t = 0; t < AFTER_FOOTNOTE_SAMPLE_MS; t += AFTER_FOOTNOTE_EVERY_MS) {
    samples.push(await logTop(chat));
    await sleep(AFTER_FOOTNOTE_EVERY_MS);
  }
  const movedPx = Math.max(...samples.map((s) => Math.abs(s - top)));
  expect(movedPx).toBe(0);
  await expect(turns.nth(3).getByTestId("turn-usage")).toHaveCount(1);
  await screenshot(page, "footnote-shows-turn-usage", "footnote-while-scrolled-up");
});

test("footnote-unknown-cost", async () => {
  test.setTimeout(LONG_TEST_MS);
  // A pre-5b turn (no cache split; its cost field meant the SDK's running total).
  const { page, launched, seeded } = await seededApp((tz, endDay) => [
    {
      project: "legacy",
      thread: "L",
      title: "Legacy turn",
      model: "claude-sonnet-4-6",
      at: localNoonIso(tz, endDay),
      uncached: 1000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 234,
      costUsd: 0.42,
      detail: false,
    },
  ]);
  await addProject(launched, repo());
  const { chat } = await firstTurn(page, "usage-unknown-cost");
  await expect(chat.getByTestId("turn-usage")).toHaveAttribute("title", "1.5k tokens · — · 4.2s · 75% cached");
  await screenshot(page, "footnote-unknown-cost", "unknown-cost");

  const legacyId = seeded.threads.L!;
  await page.locator(`[data-testid="thread-row"][data-thread-id="${legacyId}"]`).click();
  const legacy = panelOf(page, legacyId);
  const footnote = legacy.getByTestId("turn-usage");
  await expect(footnote).toHaveAttribute("title", "1.2k tokens · —", { timeout: UI_TIMEOUT_MS });
  await footnote.click();
  const lines = await detailLines(legacy);
  expect(lines).toContain("Cache read —");
  expect(lines).toContain("Cost —");
  await screenshot(page, "footnote-unknown-cost", "legacy-detail");
});

/** The thread's details, where its usage lives. */
const openDetails = async (chat: Locator): Promise<void> => {
  const toggle = chat.getByTestId("chat-details-toggle");
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
};
const threadTotal = async (chat: Locator): Promise<Locator> => {
  await openDetails(chat);
  return chat.getByTestId("chat-details-usage-total");
};

test("thread-total-in-top-bar", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page } = await chatApp();
  const origin = await page.evaluate(() => performance.timeOrigin);
  const { chat } = await firstTurn(page, "usage-basic");
  const total = await threadTotal(chat);
  await expect(total).toContainText("1.5k tokens · $0.01", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "thread-total-in-top-bar", "one-turn");

  await sendAndWait(chat, "usage-second", 2);
  await expect(total).toContainText("1.7k tokens · $0.02", { timeout: UI_TIMEOUT_MS });
  // Exact numbers in its title: 1,700 tokens and $0.02 exactly (0.0123 + 0.0077).
  await expect(total).toHaveAttribute("title", /1,700 tokens/);
  await expect(total).toHaveAttribute("title", /\$0\.02(?!\d)/);
  // Live: the same document, never reloaded.
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
  await screenshot(page, "thread-total-in-top-bar", "two-turns");

  await page.getByTestId("new-chat").click();
  const draft = draftPanels(page).first();
  await expect(draft).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(draft.getByTestId("chat-details-toggle")).toHaveCount(0);
  await screenshot(page, "thread-total-in-top-bar", "draft-has-none");
});

test("panel-totals-match-seed", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, endDay, tz } = await seededApp(SMALL_SEED);
  await openUsageReady(page);

  await expect(tileValue(page, "today")).toHaveText("$0.50");
  await expect(tileSub(page, "today")).toHaveText("1.2k tokens · 1 turn");
  await expect(tileValue(page, "7d")).toHaveText("$3.85");
  await expect(tileSub(page, "7d")).toHaveText("9k tokens · 4 turns");
  await expect(tileValue(page, "30d")).toHaveText("≥ $3.85");
  await expect(tileSub(page, "30d")).toHaveText("12.3k tokens · 5 turns");
  await expect(page.getByTestId("usage-cache")).toHaveAttribute("data-range", "30d");
  await expect(cacheValue(page)).toHaveText("68%");
  await screenshot(page, "panel-totals-match-seed", "tiles");

  // Each list: known cost descending (ties: tokens descending, then name).
  const byProject30 = await listRows(page.getByTestId("usage-by-project"));
  expect(byProject30).toEqual([
    { label: "beta", sub: null, tokens: "8.1k", cost: "≥ $2.00" },
    { label: "alpha", sub: null, tokens: "4.2k", cost: "$1.85" },
  ]);
  const byModel30 = await listRows(page.getByTestId("usage-by-model"));
  expect(byModel30).toEqual([
    // UI v3: the provider is the row's logo; the label is the model's own.
    { label: "claude-sonnet-4-6", sub: null, tokens: "8.7k", cost: "≥ $2.10" },
    { label: "claude-opus-4-7", sub: null, tokens: "3.6k", cost: "$1.75" },
  ]);
  const threads30 = await listRows(page.getByTestId("usage-threads"));
  expect(threads30).toEqual([
    { label: "Fix tests", sub: "beta", tokens: "8.1k", cost: "≥ $2.00" },
    { label: "Refactor parser", sub: "alpha", tokens: "3.6k", cost: "$1.75" },
    { label: "Write docs", sub: "alpha", tokens: "600", cost: "$0.10" },
  ]);

  const expectedBars = new Map<number, { cost: string; tokens: string }>([
    [0, { cost: "0.5", tokens: "1200" }],
    [-1, { cost: "1.25", tokens: "2400" }],
    [-3, { cost: "0.1", tokens: "600" }],
    [-6, { cost: "2", tokens: "4800" }],
    [-10, { cost: "null", tokens: "3300" }],
  ]);
  const expectedCostText = new Map<number, string>([
    [0, "$0.50"],
    [-1, "$1.25"],
    [-3, "$0.10"],
    [-6, "$2.00"],
    [-10, "—"],
  ]);
  const shown = await readBars(page);
  expect(shown).toHaveLength(USAGE_DAYS);
  const table = await readTable(page);
  expect(table).toHaveLength(USAGE_DAYS);
  for (let i = 0; i < USAGE_DAYS; i++) {
    const offset = i - (USAGE_DAYS - 1);
    const day = addDaysTo(endDay, offset);
    const want = expectedBars.get(offset) ?? { cost: "0", tokens: "0" };
    expect(shown[i]).toEqual({ day, cost: want.cost, partial: null, tokens: want.tokens });
    const tokens = Number(want.tokens);
    expect(table[i]).toEqual([
      formatDayLabel(day),
      expectedCostText.get(offset) ?? "$0.00",
      new Intl.NumberFormat("en-US").format(tokens),
      tokens === 0 ? "0" : "1",
    ]);
  }
  // The −40 row is in no bar: the bars add up to the 30-day tile, not to the lifetime.
  const barTokens = shown.reduce((n, b) => n + Number(b.tokens), 0);
  expect(barTokens).toBe(12_300);
  await screenshot(page, "panel-totals-match-seed", "chart-and-lists-30d");

  await page.getByTestId("usage-range").locator('button[data-value="7d"]').click();
  await expect(page.getByTestId("usage-range")).toHaveAttribute("data-value", "7d");
  await expect(page.getByTestId("usage-cache")).toHaveAttribute("data-range", "7d", { timeout: UI_TIMEOUT_MS });
  await expect(cacheValue(page)).toHaveText("68%");
  await expect
    .poll(() => listRows(page.getByTestId("usage-by-project")), { timeout: UI_TIMEOUT_MS })
    .toEqual([
      { label: "beta", sub: null, tokens: "4.8k", cost: "$2.00" },
      { label: "alpha", sub: null, tokens: "4.2k", cost: "$1.85" },
    ]);
  await screenshot(page, "panel-totals-match-seed", "range-7d");
  await usagePanel(page).evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await screenshot(page, "panel-totals-match-seed", "range-7d-bottom");

  evidence("panel-totals-match-seed", {
    test: "panel-totals-match-seed",
    tzIsRenderer: tz === (await rendererDay(page)).tz,
    bars: USAGE_DAYS,
    nonZeroBars: shown.filter((b) => b.tokens !== "0").length,
    unknownCostBars: shown.filter((b) => b.cost === "null").length,
    barTokens,
    lifetimeRowInBars: false,
    tiles: { today: { cost: 0.5, tokens: 1200, turns: 1 }, d7: { cost: 3.85, tokens: 9000 }, d30: { cost: 3.85, partial: true, tokens: 12_300, turns: 5 } },
    cache30: { read: 7100, known: 10_500, pct: 68 },
    cache7: { read: 5100, known: 7500, pct: 68 },
    listsMatch: true,
  });
});

test("panel-opens-by-shortcut", async () => {
  test.setTimeout(LONG_TEST_MS);
  const dataDir = dataRoot();
  const first = await launchTerminalApp({ dataDir });
  apps.push(first);
  tempDirs.push(first.zdotdir);
  const page = first.page;
  await connected(page);
  await expect(page.getByTestId("dock-tab")).toHaveCount(0);
  await page.keyboard.press("Meta+KeyU");
  await expect(usagePanel(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.locator('[data-testid="dock-tab"][data-kind="usage"]')).toHaveCount(1);
  await screenshot(page, "panel-opens-by-shortcut", "from-empty-dock");

  await addProject(first, repo());
  const draft = draftPanels(page).first();
  const input = draft.getByTestId("composer-input");
  await input.click();
  await input.fill("half-typed");
  const tabsBefore = await page.getByTestId("dock-tab").count();
  await page.keyboard.press("Meta+KeyU");
  await expect(activeTab(page)).toHaveAttribute("data-kind", "usage", { timeout: UI_TIMEOUT_MS });
  expect(await page.getByTestId("dock-tab").count()).toBe(tabsBefore);
  await expect(usagePanel(page)).toHaveCount(1);
  await screenshot(page, "panel-opens-by-shortcut", "second-press-activates");

  // Carry-over (Task 5): ⌘J on the Usage panel opens a terminal on the first project.
  await showSidebarTab(page, "projects");
  const firstProjectId = await page.getByTestId("sidebar-project").first().getAttribute("data-project-id");
  const termTabs = page.locator('[data-testid="dock-tab"][data-kind="terminal"]');
  await press(page, "Meta+KeyJ");
  await expect(termTabs).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect.poll(async () => (await terminals(page)).map((t) => t.projectId), { timeout: UI_TIMEOUT_MS }).toEqual([
    firstProjectId,
  ]);
  await screenshot(page, "panel-opens-by-shortcut", "terminal-from-usage");

  await page.locator('[data-testid="dock-tab"][data-kind="usage"]').click();
  await waitForSavedLayout(dataDir, (row) => JSON.stringify(row.body).includes('"usage"'), UI_TIMEOUT_MS);
  await closeApp(first);

  const again = await launchTerminalApp({ dataDir });
  apps.push(again);
  tempDirs.push(again.zdotdir);
  const page2 = again.page;
  await connected(page2);
  const usageTab = page2.locator('[data-testid="dock-tab"][data-kind="usage"]');
  await expect(usageTab).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await usageTab.click();
  await expect(usagePanel(page2)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  await screenshot(page2, "panel-opens-by-shortcut", "restored-after-relaunch");

  await press(page2, "Meta+KeyW");
  await expect(usagePanel(page2)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await expect(usageTab).toHaveCount(0);
  await screenshot(page2, "panel-opens-by-shortcut", "closed-by-cmd-w");
});

test("panel-live-update", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page } = await chatApp();
  const chatPanelId = (await draftPanels(page).first().getAttribute("data-panel-id"))!;
  await press(page, "Meta+Backslash");
  await expect(draftPanels(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await page.keyboard.press("Meta+KeyU");
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  const { endDay } = await rendererDay(page);
  const todayBar = barOf(page, endDay);
  // A fresh app: the panel starts empty, so its chart is not drawn yet.
  await expect(page.getByTestId("usage-empty")).toBeVisible();
  await expect(tileValue(page, "today")).toHaveText("$0.00");
  await screenshot(page, "panel-live-update", "before");

  const chat = panelById(page, chatPanelId);
  await chat.getByTestId("composer-input").fill("usage-basic");
  await chat.getByTestId("composer-send").click();
  await expect(chat.getByTestId("turn-usage")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const completedAt = Date.now();
  await expect(todayBar).toHaveAttribute("data-tokens", "1545", { timeout: LIVE_UPDATE_MAX_MS });
  const delayMs = Date.now() - completedAt;
  expect(Number(await todayBar.getAttribute("data-cost"))).toBeCloseTo(0.0123, 9);
  await expect(tileValue(page, "today")).toHaveText("$0.01");
  await expect(tileSub(page, "today")).toHaveText("1.5k tokens · 1 turn");
  const threadId = (await chat.getAttribute("data-thread-id"))!;
  await expect(page.locator(`[data-testid="usage-thread-row"][data-thread-id="${threadId}"]`)).toHaveCount(1);
  await screenshot(page, "panel-live-update", "after-turn");

  const frames = await frameCounter(page);
  await sleep(COALESCE_SETTLE_MS);
  frames.reset();
  await sleep(IDLE_WINDOW_MS);
  const idle = frames.read();
  await frames.off();
  expect(idle.summaries).toBeLessThanOrEqual(USAGE_IDLE_FRAMES_MAX);
  perfRecord("panel-live-update", "idleUsageFrames", idle.summaries, USAGE_IDLE_FRAMES_MAX);
  await screenshot(page, "panel-live-update", "idle");

  evidence("panel-live-update", {
    test: "panel-live-update",
    tokensRise: 1545,
    costRise: 0.0123,
    updateDelayMs: delayMs,
    updateBudgetMs: LIVE_UPDATE_MAX_MS,
    idleWindowMs: IDLE_WINDOW_MS,
    idleUsageFrames: idle.summaries,
    idleAllFrames: idle.all,
    idleFramesMax: USAGE_IDLE_FRAMES_MAX,
  });
});

test("live-update-concurrent-turns", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, launched } = await chatApp();
  await press(page, "Meta+Backslash");
  await press(page, "Meta+Backslash");
  await expect(draftPanels(page)).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  const ids = await draftPanels(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-panel-id")!));
  // The Usage panel goes below the third chat, so all three chats stay visible.
  await press(page, "Meta+Shift+Backslash");
  await expect(draftPanels(page)).toHaveCount(4, { timeout: UI_TIMEOUT_MS });
  await page.keyboard.press("Meta+KeyU");
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  const { endDay } = await rendererDay(page);

  for (const id of ids) await panelById(page, id).getByTestId("composer-input").fill("usage-second");
  for (const id of ids) await expect(panelById(page, id).getByTestId("composer-send")).toBeEnabled();
  const sent = await page.evaluate((panelIds) => {
    const at: number[] = [];
    for (const pid of panelIds) {
      const send = document.querySelector<HTMLButtonElement>(
        `[data-testid="chat-panel"][data-panel-id="${pid}"] [data-testid="composer-send"]`,
      );
      if (send === null || send.disabled) continue;
      send.click();
      at.push(performance.now());
    }
    return { clicked: at.length, spreadMs: at.length === 0 ? 0 : at.at(-1)! - at[0]! };
  }, ids);
  expect(sent.clicked).toBe(3);
  expect(sent.spreadMs).toBeLessThanOrEqual(SEND_SPREAD_MAX_MS);
  for (const id of ids) {
    await expect(panelById(page, id).getByTestId("turn-usage")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  }
  await expect(barOf(page, endDay)).toHaveAttribute("data-tokens", String(3 * 155), { timeout: UI_TIMEOUT_MS });
  await expect(tileSub(page, "today")).toHaveText("465 tokens · 3 turns");
  await expect(tileValue(page, "today")).toHaveText("$0.02");
  expect(Number(await barOf(page, endDay).getAttribute("data-cost"))).toBeCloseTo(3 * 0.0077, 9);
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready");
  expect(usageRows(launched.dataDir)).toHaveLength(3);
  await screenshot(page, "live-update-concurrent-turns", "three-turns-counted");
});

test("expensive-thread-opens", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, seeded } = await seededApp(SMALL_SEED);
  await openUsageReady(page);
  const row = page.getByTestId("usage-thread-row").first();
  await expect(row).toHaveAttribute("data-thread-id", seeded.threads.B1!);
  await screenshot(page, "expensive-thread-opens", "panel");
  await row.click();
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", seeded.threads.B1!, { timeout: UI_TIMEOUT_MS });
  const chat = panelOf(page, seeded.threads.B1!);
  // The thread's lifetime, the −40-day turn included: 4.8k + 3.3k + 10k tokens, 2.00 + 9.99 known.
  await expect(await threadTotal(chat)).toContainText("18.1k tokens · ≥ $11.99", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "expensive-thread-opens", "thread-open");
});

test("rate-limit-status", async () => {
  test.setTimeout(LONG_TEST_MS);
  const dataDir = dataRoot();
  const { launched, page } = await chatApp(dataDir);
  await firstTurn(page, "usage-rate-limit");
  await openUsageReady(page);

  const expectedReset = (p: Page, iso: string) =>
    p.evaluate((ms) => {
      // A reset a day or more away reads as the weekday and the 24-hour time.
      const at = new Intl.DateTimeFormat("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);
      return `Resets ${at.replace(",", "")}`;
    }, Date.parse(iso));
  const checkRows = async (p: Page) => {
    const five = p.locator('[data-testid="usage-rate-limit"][data-window="five_hour"]');
    const week = p.locator('[data-testid="usage-rate-limit"][data-window="seven_day"]');
    await expect(five).toContainText("5-hour", { timeout: UI_TIMEOUT_MS });
    // The share LEFT (42 % used is 58 % left: success, above 50 %).
    await expect(five).toContainText("58% left");
    await expect(five.getByRole("meter")).toHaveAttribute("aria-valuenow", "58");
    await expect(five).toHaveAttribute("data-tone", "success");
    await expect(five).toContainText(await expectedReset(p, "2099-01-01T15:40:00Z"));
    await expect(week).toContainText("Weekly");
    await expect(week).toContainText("19% left");
    await expect(week).toHaveAttribute("data-status", "warning");
    await expect(week.getByRole("meter")).toHaveAttribute("aria-valuenow", "19");
    await expect(week).toContainText(await expectedReset(p, "2099-01-03T00:00:00Z"));
    // Below 20 % left: the danger status token's colour.
    await expect(week).toHaveAttribute("data-tone", "danger");
    const [fill, danger] = await week.getByRole("meter").evaluate((m) => {
      const probe = document.createElement("div");
      probe.className = "bg-status-danger";
      document.body.append(probe);
      const want = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return [getComputedStyle(m.firstElementChild as HTMLElement).backgroundColor, want];
    });
    expect(fill).toBe(danger);
  };
  await checkRows(page);
  await expect(page.getByTestId("rate-limits-account-claude-default").getByText(NO_LIMITS_NOTE)).toHaveCount(0);
  await screenshot(page, "rate-limit-status", "rows");
  const stored = rateLimitRows(dataDir);

  await page.locator('[data-testid="dock-tab"][data-kind="usage"]').click();
  await waitForSavedLayout(dataDir, (row) => JSON.stringify(row.body).includes('"usage"'), UI_TIMEOUT_MS);
  await closeApp(launched);
  const again = await launch(dataDir);
  const usageTab = again.page.locator('[data-testid="dock-tab"][data-kind="usage"]');
  await expect(usageTab).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await usageTab.click();
  await expect(usagePanel(again.page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  await checkRows(again.page);
  const rowsAfterRelaunch = await again.page.getByTestId("usage-rate-limit").count();
  await screenshot(again.page, "rate-limit-status", "after-relaunch");

  const fresh = await launch();
  await openUsageReady(fresh.page);
  await expect(fresh.page.getByText(NO_LIMITS_NOTE).first()).toBeVisible();
  await expect(fresh.page.getByTestId("usage-rate-limit")).toHaveCount(0);
  // UI 3: the "Plan left" section stays, its card in the no-data state; the status bar's usage chip
  // reads "—" for the selected Claude account (no data yet), never another account's numbers.
  // The seeded Codex account has its own card (also empty): this is the Claude account's.
  await expect(fresh.page.getByTestId("rate-limits-account-claude-default").getByTestId("usage-plan-empty")).toBeVisible();
  await expect(fresh.page.getByTestId("usage-five-hour-text")).toHaveText("—");
  await screenshot(fresh.page, "rate-limit-status", "fresh-data-dir");

  evidence("rate-limit-status", {
    test: "rate-limit-status",
    storedWindows: stored.length,
    storedUsedPct: stored.map((r) => r.usedPct),
    storedStatusWarning: stored.some((r) => r.status === "warning"),
    resetsAtStoredAsIso: stored.every((r) => r.resetsAt !== null && Number.isFinite(Date.parse(r.resetsAt))),
    rowsAfterRelaunch,
    warnFill: true,
    freshRows: 0,
    freshNoteShown: true,
  });
});

test("cumulative-usage-differenced", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, launched } = await chatApp();
  const { chat, threadId } = await firstTurn(page, "usage-cum-1");
  const footnotes = chat.getByTestId("turn-usage");
  const rows = () => usageRows(launched.dataDir).filter((r) => r.threadId === threadId);
  await expect(footnotes.nth(0)).toHaveAttribute("title", /\$0\.30/);
  expect(rows()).toHaveLength(1);
  expect(close(rows()[0]!.costUsd!, 0.3)).toBe(true);
  await screenshot(page, "cumulative-usage-differenced", "turn-1-fresh");

  // Resumed: the session's running total is 0.75, so this turn is 0.75 − 0.30.
  await sendAndWait(chat, "usage-cum-2", 2);
  await expect(footnotes.nth(1)).toHaveAttribute("title", /\$0\.45/);
  await expect(footnotes.nth(1)).not.toContainText("≥");
  const two = rows();
  expect(two).toHaveLength(2);
  expect(close(two[1]!.costUsd!, 0.45)).toBe(true);
  expect(two[1]!.inputTokens).toBe(200);
  expect(two[1]!.outputTokens).toBe(70);
  expect(two[1]!.sessionId).toBe(two[0]!.sessionId);
  await screenshot(page, "cumulative-usage-differenced", "turn-2-resumed");

  // The stored session is gone: the resume fails, the engine retries fresh, which reports 0.20.
  await sendAndWait(chat, "usage-cum-3", 3);
  await expect(chat.getByTestId("turn-notice")).toHaveCount(1);
  await expect(footnotes.nth(2)).toHaveAttribute("title", /\$0\.20/);
  const three = rows();
  // No zero-usage row from the failed resume attempt.
  expect(three).toHaveLength(3);
  expect(three.every((r) => r.inputTokens + r.outputTokens > 0)).toBe(true);
  expect(close(three[2]!.costUsd!, 0.2)).toBe(true);
  expect(three[2]!.sessionId).not.toBe(three[1]!.sessionId);
  const sum3 = three.reduce((s, r) => s + (r.costUsd ?? 0), 0);
  expect(close(sum3, 0.95)).toBe(true);
  // The thread total is the sum of the turns (0.30 + 0.45 + 0.20), not the last running total.
  await expect(await threadTotal(chat)).toContainText("530 tokens · $0.95", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "cumulative-usage-differenced", "turn-3-fresh-after-missing-resume");

  // The running total drops below the baseline without a clear restart (final-review I1): the
  // turn is still stored, with the main-loop fallback tokens (the scripted agent's fallback is
  // its reported totals: 120 + 40) and an unknown cost; nothing is billed twice.
  await sendAndWait(chat, "usage-cum-4", 4);
  await expect(footnotes.nth(3)).toHaveAttribute("title", /^160 tokens · —/);
  const four = rows();
  expect(four).toHaveLength(4);
  expect(four[3]!.costUsd).toBeNull();
  expect(four[3]!.inputTokens).toBe(120);
  expect(four[3]!.outputTokens).toBe(40);
  expect(four[3]!.sessionId).toBe(four[2]!.sessionId);
  const knownSum = four.reduce((s, r) => s + (r.costUsd ?? 0), 0);
  expect(close(knownSum, 0.95)).toBe(true);
  await expect(await threadTotal(chat)).toContainText("690 tokens · ≥ $0.95", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "cumulative-usage-differenced", "turn-4-drop-without-restart");

  evidence("cumulative-usage-differenced", {
    test: "cumulative-usage-differenced",
    perTurnCost: four.map((r) => r.costUsd),
    perTurnTokens: four.map((r) => r.inputTokens + r.outputTokens),
    resumedSameSession: two[1]!.sessionId === two[0]!.sessionId,
    freshSessionAfterMissingResume: three[2]!.sessionId !== three[1]!.sessionId,
    zeroUsageRows: four.filter((r) => r.inputTokens + r.outputTokens === 0).length,
    dropTurnCostNull: four[3]!.costUsd === null,
    threadKnownCost: Number(knownSum.toFixed(4)),
    lastReportedCumulative: 0.1,
    threadTotalIsSumOfTurns: true,
  });
});

/*
 * Final-review I1/I2: raw SDK frames (`result`, `stream_event` `message_delta`, `assistant`),
 * recorded in the SDK 0.3.332 shapes, replayed through the Claude adapter's own mapping
 * (`sdkFrames` fixtures). Whole-prompt inputs, canonical model ids, a model restored without
 * `canonicalModel`, and a running total that drops without a clear restart.
 */
test("sdk-frames-usage-per-turn", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, launched } = await chatApp();
  const { chat, threadId } = await firstTurn(page, "sdk-cum-1");
  const footnotes = chat.getByTestId("turn-usage");
  const rows = () => usageRows(launched.dataDir).filter((r) => r.threadId === threadId);

  // Fresh: the totals are the turn. Sonnet 1000 + 2000 cached + 500 written = 3500 prompt, haiku 100.
  await expect(footnotes.nth(0)).toHaveAttribute("title", /^3\.9k tokens · \$0\.41/);
  const one = rows();
  expect(one).toHaveLength(1);
  expect(one[0]!.inputTokens).toBe(3600);
  expect(one[0]!.outputTokens).toBe(320);
  expect(one[0]!.cacheReadTokens).toBe(2000);
  expect(one[0]!.cacheCreationTokens).toBe(500);
  expect(close(one[0]!.costUsd!, 0.41)).toBe(true);
  expect(one[0]!.model).toBe("claude-sonnet-4-6");
  await screenshot(page, "sdk-frames-usage-per-turn", "turn-1-fresh");

  // Resumed: per-model differences (haiku came back without `canonicalModel`, unchanged: no row).
  await sendAndWait(chat, "sdk-cum-2", 2);
  await expect(footnotes.nth(1)).toHaveAttribute("title", /^3\.9k tokens · \$0\.50/);
  const two = rows();
  expect(two).toHaveLength(2);
  expect(two[1]!.inputTokens).toBe(3500);
  expect(two[1]!.outputTokens).toBe(400);
  expect(two[1]!.cacheReadTokens).toBe(3000);
  expect(close(two[1]!.costUsd!, 0.5)).toBe(true);
  expect(two[1]!.sessionId).toBe(two[0]!.sessionId);

  // The totals restart from zero without a clear restart: stored anyway, with the main-loop
  // tokens (150 in, 40 out) and an unknown cost. Before the fix the clamped deltas were all zero
  // and the turn vanished.
  await sendAndWait(chat, "sdk-cum-drop", 3);
  await expect(footnotes.nth(2)).toHaveAttribute("title", /^190 tokens · —/);
  const three = rows();
  expect(three).toHaveLength(3);
  expect(three[2]!.costUsd).toBeNull();
  expect(three[2]!.inputTokens).toBe(150);
  expect(three[2]!.outputTokens).toBe(40);
  expect(three[2]!.model).toBe("claude-sonnet-4-6");
  await screenshot(page, "sdk-frames-usage-per-turn", "turn-3-drop");

  // The drop's snapshot is the new baseline: 0.20 − 0.05, 750 − 250 tokens, a known cost.
  await sendAndWait(chat, "sdk-cum-after-drop", 4);
  await expect(footnotes.nth(3)).toHaveAttribute("title", /^500 tokens · \$0\.15/);
  const four = rows();
  expect(four).toHaveLength(4);
  expect(close(four[3]!.costUsd!, 0.15)).toBe(true);
  expect(four[3]!.inputTokens).toBe(400);
  expect(four[3]!.outputTokens).toBe(100);
  const turnIds = new Set(four.map((r) => r.turnId));
  expect(turnIds.size).toBe(4);
  // 3920 + 3900 + 190 + 500 tokens; 0.41 + 0.50 + 0.15 known, the drop unknown.
  await expect(await threadTotal(chat)).toContainText("8.5k tokens · ≥ $1.06", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "sdk-frames-usage-per-turn", "turn-4-after-drop");

  evidence("sdk-frames-usage-per-turn", {
    test: "sdk-frames-usage-per-turn",
    turnsSent: 4,
    usageRows: four.length,
    distinctTurns: turnIds.size,
    perTurnCost: four.map((r) => r.costUsd),
    perTurnTokens: four.map((r) => r.inputTokens + r.outputTokens),
    dropTurnCostNull: four[2]!.costUsd === null,
    dropTurnUsesMainLoopTokens: four[2]!.inputTokens === 150 && four[2]!.outputTokens === 40,
    afterDropCostKnown: four[3]!.costUsd !== null,
  });
});

/*
 * Final-review I1: `/clear` (a `conversation_reset` frame, then a zero result) is stored as a zero
 * turn whatever session id its result carries, so the next turn has a known cost and the thread
 * total never carries a permanent `≥`.
 */
test("sdk-frames-clear-keeps-cost-known", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, launched } = await chatApp();
  const { chat, threadId } = await firstTurn(page, "sdk-clear-1");
  const footnotes = chat.getByTestId("turn-usage");
  const rows = () => usageRows(launched.dataDir).filter((r) => r.threadId === threadId);
  await expect(footnotes.nth(0)).toHaveAttribute("title", /^1\.2k tokens · \$0\.30/);

  // `/clear` whose result carries a new session id.
  await sendAndWait(chat, "sdk-clear-new", 2);
  await expect(footnotes.nth(1)).toHaveAttribute("title", /^0 tokens · \$0\.00/);
  const two = rows();
  expect(two).toHaveLength(2);
  expect(two[1]!.costUsd).toBe(0);
  expect(two[1]!.sessionId).not.toBe(two[0]!.sessionId);

  await sendAndWait(chat, "sdk-clear-next", 3);
  await expect(footnotes.nth(2)).toHaveAttribute("title", /^500 tokens · \$0\.12/);
  expect(rows()[2]!.sessionId).toBe(two[1]!.sessionId);

  // `/clear` whose result keeps the session id.
  await sendAndWait(chat, "sdk-clear-same", 4);
  await expect(footnotes.nth(3)).toHaveAttribute("title", /^0 tokens · \$0\.00/);
  await sendAndWait(chat, "sdk-clear-next", 5);
  await expect(footnotes.nth(4)).toHaveAttribute("title", /^500 tokens · \$0\.12/);
  const five = rows();
  expect(five).toHaveLength(5);
  expect(five.every((r) => r.costUsd !== null)).toBe(true);
  // 1200 + 0 + 500 + 0 + 500 tokens; 0.30 + 0.12 + 0.12, every cost known: no `≥`.
  await expect(await threadTotal(chat)).toContainText("2.2k tokens · $0.54", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "sdk-frames-clear-keeps-cost-known", "after-two-clears");

  evidence("sdk-frames-clear-keeps-cost-known", {
    test: "sdk-frames-clear-keeps-cost-known",
    turnsSent: 5,
    usageRows: five.length,
    perTurnCost: five.map((r) => r.costUsd),
    clearTurnsZero: five[1]!.costUsd === 0 && five[3]!.costUsd === 0,
    newIdAfterClear: five[1]!.sessionId !== five[0]!.sessionId,
    sameIdAfterSecondClear: five[3]!.sessionId === five[2]!.sessionId,
    unknownCostTurns: five.filter((r) => r.costUsd === null).length,
    threadTotalHasNoPartialMark: true,
  });
});

/** Waits for turn `n` (1-based) of `chat` to end in `state`. */
async function turnEnded(chat: Locator, n: number, state: string): Promise<void> {
  await expect(chat.locator("[data-turn-state]")).toHaveCount(n, { timeout: UI_TIMEOUT_MS });
  await expect(chat.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", state, {
    timeout: UI_TIMEOUT_MS,
  });
}

/*
 * Final-review I3 and M1: raw `rate_limit_event` frames through the adapter's conversion (fraction
 * to %, epoch seconds and ms, the plausibility window, `allowed_warning`, a block without a window),
 * the store's keep/reset rules, the `unknown` block's expiry, a passed reset, and "as of" following
 * an identical observation.
 */
test("sdk-frames-rate-limits", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, launched } = await chatApp();
  const dataDir = launched.dataDir;
  const sentAt = Date.now();
  const { chat } = await firstTurn(page, "sdk-rate-1");
  // The panel in a split beside the chat, so later turns are sent with the panel visible.
  await press(page, "Meta+Backslash");
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await page.keyboard.press("Meta+KeyU");
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  await expect(chat.getByTestId("composer-input")).toBeVisible();
  const row = (w: string): Locator => page.locator(`[data-testid="usage-rate-limit"][data-window="${w}"]`);
  const byWindow = () => Object.fromEntries(rateLimitRows(dataDir).map((r) => [r.window, r]));

  const first = byWindow();
  expect(Object.keys(first).sort()).toEqual(["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "unknown"]);
  expect(first.five_hour!.status).toBe("warning");
  expect(first.five_hour!.usedPct).toBeCloseTo(42, 6);
  // Epoch seconds and epoch milliseconds both land as the right instant.
  expect(Math.abs(Date.parse(first.five_hour!.resetsAt!) - (sentAt + 7_200_000))).toBeLessThan(RESET_SLACK_MS);
  expect(first.seven_day!.usedPct).toBeCloseTo(81.5, 6);
  expect(Math.abs(Date.parse(first.seven_day!.resetsAt!) - (sentAt + 172_800_000))).toBeLessThan(RESET_SLACK_MS);
  // Utilization 1.7 is not a fraction, and a 2100 reset is implausible: both unknown.
  expect(first.seven_day_opus!.usedPct).toBeNull();
  expect(first.seven_day_opus!.resetsAt).toBeNull();
  expect(first.seven_day_sonnet!.usedPct).toBeCloseTo(30, 6);
  expect(first.unknown!.status).toBe("rejected");

  await expect(row("five_hour")).toHaveAttribute("data-status", "warning", { timeout: UI_TIMEOUT_MS });
  await expect(row("five_hour")).toContainText("58% left");
  await expect(row("seven_day")).toContainText("18% left");
  await expect(row("seven_day_opus")).toContainText("Allowed");
  await expect(row("seven_day_opus").getByRole("meter")).toHaveCount(0);
  await expect(row("seven_day_sonnet")).toContainText("70% left");
  await expect(row("unknown")).toContainText("Rejected");
  await screenshot(page, "sdk-frames-rate-limits", "raw-frames-converted");

  // Past the block's reset time: the next observation drops it. A status change and a new window
  // both clear the percent; the same window without a percent keeps it.
  await sleep(Math.max(0, sentAt + UNKNOWN_BLOCK_RESET_MS + RESET_SLACK_MS - Date.now()));
  await sendAndWait(chat, "sdk-rate-2", 2);
  await expect(row("unknown")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  const second = byWindow();
  expect(second.unknown).toBeUndefined();
  expect(second.five_hour!.status).toBe("allowed");
  expect(second.five_hour!.usedPct).toBeNull();
  expect(second.five_hour!.resetsAt).toBe(first.five_hour!.resetsAt);
  expect(second.seven_day!.usedPct).toBeNull();
  expect(second.seven_day!.resetsAt).not.toBe(first.seven_day!.resetsAt);
  expect(second.seven_day_sonnet!.usedPct).toBeCloseTo(30, 6);
  await expect(row("five_hour")).toHaveAttribute("data-status", "allowed", { timeout: UI_TIMEOUT_MS });
  await expect(row("five_hour")).not.toContainText("% left");
  await expect(row("five_hour").getByRole("meter")).toHaveCount(0);
  await expect(row("seven_day")).not.toContainText("% left");
  await expect(row("seven_day_sonnet")).toContainText("70% left");
  await screenshot(page, "sdk-frames-rate-limits", "status-and-window-changes");

  // Aged on disk: the 5-hour row observed 10 minutes ago, an opus window whose reset has passed,
  // and an `unknown` block without a reset time observed 5 hours ago (kept), then 7 (expired).
  const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
  writeDb(dataDir, [
    { name: "age", sql: `UPDATE rate_limits SET observed_at = ? WHERE "window" = 'five_hour'`, params: [iso(-TEN_MINUTES_MS)] },
    {
      name: "passed",
      sql: `UPDATE rate_limits SET used_pct = 90, resets_at = ? WHERE "window" = 'seven_day_opus'`,
      params: [iso(-MINUTE_MS)],
    },
    {
      name: "block",
      sql: `INSERT INTO rate_limits (agent, "window", status, used_pct, resets_at, observed_at)
        VALUES ('claude', 'unknown', 'rejected', NULL, NULL, ?)`,
      params: [iso(-5 * HOUR_MS)],
    },
  ]);
  // Any usage change recomputes the summary.
  await sendAndWait(chat, "usage-basic", 3);
  await expect(row("five_hour")).toContainText("as of 10 minutes ago", { timeout: UI_TIMEOUT_MS });
  await expect(row("unknown")).toContainText("Rejected");
  // A passed reset is not current: Unknown, with an empty meter, never "10% left".
  await expect(row("seven_day_opus")).toHaveAttribute("data-status", "unknown");
  await expect(row("seven_day_opus")).toContainText("Unknown");
  await expect(row("seven_day_opus")).toContainText("Reset since last update");
  await expect(row("seven_day_opus").getByRole("meter")).toHaveCount(0);
  await screenshot(page, "sdk-frames-rate-limits", "aged-rows");

  writeDb(dataDir, [
    { name: "block-old", sql: `UPDATE rate_limits SET observed_at = ? WHERE "window" = 'unknown'`, params: [iso(-7 * HOUR_MS)] },
  ]);
  await sendAndWait(chat, "usage-basic", 4);
  await expect(row("unknown")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });

  // An identical observation and no usage (a failed turn with zero totals): only `observed_at`
  // moves, by more than a minute, and that alone refreshes "as of".
  await chat.getByTestId("composer-input").fill("sdk-rate-same");
  await chat.getByTestId("composer-send").click();
  await turnEnded(chat, 5, "failed");
  await expect(row("five_hour")).not.toContainText("10 minutes ago", { timeout: UI_TIMEOUT_MS });
  await expect(row("five_hour")).toContainText(/as of (now|\d+ seconds? ago)/);
  const third = byWindow();
  expect(third.unknown).toBeUndefined();
  expect(third.five_hour!.usedPct).toBeNull();
  expect(Date.now() - Date.parse(third.five_hour!.observedAt)).toBeLessThan(MINUTE_MS);
  // The failed zero result leaves no usage row: 4 turns with usage, 5 turns.
  expect(usageRows(dataDir)).toHaveLength(4);
  await screenshot(page, "sdk-frames-rate-limits", "as-of-refreshed");

  evidence("sdk-frames-rate-limits", {
    test: "sdk-frames-rate-limits",
    windowsFromRawFrames: Object.keys(first).sort(),
    fractionToPercent: first.five_hour!.usedPct,
    warningNormalised: first.five_hour!.status === "warning",
    epochSecondsAndMsAgree: true,
    implausibleDropped: first.seven_day_opus!.resetsAt === null && first.seven_day_opus!.usedPct === null,
    windowlessAllowedSkipped: !("undefined" in first),
    unknownBlockExpiredAtReset: second.unknown === undefined,
    statusChangeClearsPct: second.five_hour!.usedPct === null,
    newWindowClearsPct: second.seven_day!.usedPct === null,
    sameWindowKeepsPct: second.seven_day_sonnet!.usedPct,
    passedResetShownUnknown: true,
    unknownBlockWithoutResetExpiresAfter6h: true,
    identicalObservationRefreshesAsOf: true,
  });
});

/*
 * Final-review M2: a turn whose failed resume attempt also stored usage has two usage rows and is
 * one turn (unknown-cost once), in the thread total (`thread_usage`) and in the panel.
 */
test("turns-count-distinct-turns", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, seeded, dataDir } = await seededApp((tz, endDay) => [
    {
      project: "retry",
      thread: "R",
      title: "Retried",
      model: "claude-sonnet-4-6",
      at: localNoonIso(tz, endDay),
      uncached: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50,
      costUsd: 0.5,
      retryAttempt: { uncached: 40, cacheRead: 0, cacheWrite: 0, output: 10, costUsd: null },
    },
    {
      project: "retry",
      thread: "R",
      title: "Retried",
      model: "claude-sonnet-4-6",
      at: localTimeIso(tz, endDay, 12, 30),
      uncached: 200,
      cacheRead: 0,
      cacheWrite: 0,
      output: 100,
      costUsd: 0.25,
    },
  ]);
  const threadId = seeded.threads.R!;
  const stored = usageRows(dataDir).filter((r) => r.threadId === threadId);
  expect(stored).toHaveLength(3);
  expect(new Set(stored.map((r) => r.turnId)).size).toBe(2);
  expect(threadUsageCounts(dataDir, threadId)).toEqual({ turns: 2, unknownCostTurns: 1 });
  await openUsageReady(page);
  // 150 + 50 + 300 tokens over two turns; one of them partly unknown.
  await expect(tileSub(page, "today")).toHaveText("500 tokens · 2 turns", { timeout: UI_TIMEOUT_MS });
  await expect(tileValue(page, "today")).toHaveText("≥ $0.75");
  await screenshot(page, "turns-count-distinct-turns", "panel");
  evidence("turns-count-distinct-turns", {
    test: "turns-count-distinct-turns",
    usageRows: stored.length,
    distinctTurns: 2,
    threadUsage: threadUsageCounts(dataDir, threadId),
    tileTurns: 2,
  });
});

/*
 * Final-review M4: a back-fill that stops on a database error says so, instead of showing its
 * partial totals as final. The queue's DELETE is made to fail, so every chunk and its skip fail.
 */
test("backfill-stopped-shows-partial", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, seeded } = await seededApp(SMALL_SEED, {
    before: (dataDir) =>
      writeDb(dataDir, [
        { name: "queue", sql: "INSERT INTO usage_backfill_queue (msg_rowid) SELECT MIN(rowid) FROM messages", params: [] },
        {
          name: "stuck",
          sql: `CREATE TRIGGER e2e_backfill_stuck BEFORE DELETE ON usage_backfill_queue
            BEGIN SELECT RAISE(ABORT, 'e2e: back-fill stuck'); END`,
          params: [],
        },
      ]),
  });
  await openUsageReady(page);
  await expect(page.getByTestId("usage-partial")).toHaveText("computing failed — partial", {
    timeout: BACKFILL_TIMEOUT_MS,
  });
  await expect(page.getByTestId("usage-computing")).toHaveCount(0);
  await screenshot(page, "backfill-stopped-shows-partial", "partial");
  // A thread's header never shows its (possibly incomplete) total as final while partial.
  const row = page.getByTestId("usage-thread-row").first();
  await expect(row).toHaveAttribute("data-thread-id", seeded.threads.B1!);
  await row.click();
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", seeded.threads.B1!, { timeout: UI_TIMEOUT_MS });
  const chat = panelOf(page, seeded.threads.B1!);
  await expect(chat.getByTestId("chat-header")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await openDetails(chat);
  await expect(chat.getByTestId("chat-details-usage-total")).toHaveCount(0);
  await screenshot(page, "backfill-stopped-shows-partial", "thread-header-without-total");
  evidence("backfill-stopped-shows-partial", {
    test: "backfill-stopped-shows-partial",
    partialShown: true,
    computingCleared: true,
    threadHeaderTotalHidden: true,
  });
});

test("day-buckets-follow-timezone", async () => {
  test.setTimeout(LONG_TEST_MS);
  const instants = ["2026-03-08T04:30:00Z", "2026-03-09T04:30:00Z"];
  const { page } = await seededApp(() =>
    instants.map((at) => ({
      project: "zones",
      thread: "Z",
      title: "Zone turn",
      model: "claude-sonnet-4-6",
      at,
      uncached: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 10,
      costUsd: 0.01,
    })),
  );
  type Summary = { daily: { day: string; totals: { turns: number } }[] };
  const turnsByDay = async (timeZone: string): Promise<Record<string, number>> => {
    const exit = await rawRpc(page, "GetUsageSummary", { timeZone, endDay: "2026-03-09", range: "7d" });
    expect(exit.ok).toBe(true);
    const summary = (exit as { value: Summary }).value;
    expect(summary.daily).toHaveLength(USAGE_DAYS);
    expect(summary.daily.at(-1)!.day).toBe("2026-03-09");
    return Object.fromEntries(summary.daily.filter((d) => d.day >= "2026-03-07").map((d) => [d.day, d.totals.turns]));
  };
  const ny = await turnsByDay("America/New_York");
  // 23:30 EST on the 7th, and 00:30 EDT on the 9th: the 23-hour 8th holds nothing.
  expect(ny).toEqual({ "2026-03-07": 1, "2026-03-08": 0, "2026-03-09": 1 });
  await screenshot(page, "day-buckets-follow-timezone", "new-york");
  const ist = await turnsByDay("Europe/Istanbul");
  expect(ist).toEqual({ "2026-03-07": 0, "2026-03-08": 1, "2026-03-09": 1 });
  await screenshot(page, "day-buckets-follow-timezone", "istanbul");
  const bad = await rawRpc(page, "GetUsageSummary", { timeZone: "Not/AZone", endDay: "2026-03-09", range: "7d" });
  expect(bad).toEqual({ ok: false, tag: "InvalidTimeZone" });
  await screenshot(page, "day-buckets-follow-timezone", "invalid-zone");
  evidence("day-buckets-follow-timezone", {
    test: "day-buckets-follow-timezone",
    newYork: ny,
    istanbul: ist,
    invalidZoneRejected: true,
  });
});

test("midnight-rolls-the-day", async () => {
  test.setTimeout(LONG_TEST_MS * 2);
  // The process zone (an ordinary midnight), then a zone whose midnight DST skips.
  for (const zone of [null, SANTIAGO] as const) {
    const env: Record<string, string> = zone === null ? {} : { TZ: zone };
    const { page, tz, endDay } = await seededApp(SMALL_SEED, {
      env,
      ...(zone === null ? {} : { endDay: SANTIAGO_SKIPPED_MIDNIGHT_EVE }),
    });
    if (zone !== null) expect(tz).toBe(zone);
    const step = zone === null ? "process-zone" : "skipped-midnight";
    const { h, m, s } = BEFORE_MIDNIGHT;
    await page.clock.install({ time: new Date(localTimeIso(tz, endDay, h, m, s)) });
    await openUsageReady(page);
    await expect(tileValue(page, "today")).toHaveText("$0.50");
    await expect(bars(page).last()).toHaveAttribute("data-day", endDay);
    await screenshot(page, "midnight-rolls-the-day", `${step}-before`);
    await page.clock.runFor(MIDNIGHT_RUN_MS);
    const next = addDaysTo(endDay, 1);
    expect(await page.evaluate((z) => new Intl.DateTimeFormat("en-CA", { timeZone: z }).format(Date.now()), tz)).toBe(
      next,
    );
    await expect(tileValue(page, "today")).toHaveText("$0.00", { timeout: UI_TIMEOUT_MS });
    await expect(bars(page).last()).toHaveAttribute("data-day", next);
    await expect(usagePanel(page)).toHaveAttribute("data-state", "ready");
    // Yesterday's noon turn is still in the chart, one bar from the end.
    await expect(barOf(page, endDay)).toHaveAttribute("data-tokens", "1200");
    expect(localDayOf(tz, Date.parse(localNoonIso(tz, endDay)))).toBe(endDay);
    await screenshot(page, "midnight-rolls-the-day", `${step}-after`);
    for (const launched of apps.toReversed()) await launched.cleanup().catch(() => undefined);
    apps = [];
  }
});

test("legacy-usage-backfilled", async () => {
  test.setTimeout(LONG_TEST_MS * 2);
  const legacy = (tz: string, endDay: string): SeedTurn[] => {
    const base = { project: "legacy", model: "claude-sonnet-4-6", cacheRead: 0, cacheWrite: 0, detail: false } as const;
    const fillerStart = Date.now() - FILLER_DAYS_AGO * DAY_MS;
    const filler: SeedTurn[] = Array.from({ length: FILLER_TURNS }, (_, i) => ({
      ...base,
      thread: "old",
      title: "Old history",
      at: new Date(fillerStart + i * FILLER_SPACING_MS).toISOString(),
      uncached: 1,
      output: 1,
      costUsd: 0.5,
    }));
    return [
      ...filler,
      { ...base, thread: "L1", title: "Legacy one", at: localNoonIso(tz, addDaysTo(endDay, -1)), uncached: 1000, output: 200, costUsd: 0.33 },
      { ...base, thread: "L2", title: "Legacy two", at: localNoonIso(tz, endDay), uncached: 500, output: 100, costUsd: 0.77 },
    ];
  };
  const { page, dataDir, seeded } = await seededApp(legacy, { before: dropUsageMigration });
  await openUsageFromStatusBar(page);
  await expect(page.getByTestId("usage-computing")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("usage-computing")).toHaveText("computing…");
  await screenshot(page, "legacy-usage-backfilled", "computing");
  await expect(page.getByTestId("usage-computing")).toHaveCount(0, { timeout: BACKFILL_TIMEOUT_MS });
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready");

  const all = usageRows(dataDir);
  expect(all).toHaveLength(FILLER_TURNS + 2);
  const mine = all.filter((r) => r.threadId === seeded.threads.L1 || r.threadId === seeded.threads.L2);
  expect(mine).toHaveLength(2);
  expect(mine.every((r) => r.costUsd === null)).toBe(true);
  expect(mine.every((r) => r.cacheReadTokens === null && r.cacheCreationTokens === null)).toBe(true);
  expect(mine.map((r) => [r.inputTokens, r.outputTokens])).toEqual([
    [1000, 200],
    [500, 100],
  ]);
  await expect(tileValue(page, "30d")).toHaveText("—");
  await expect(tileSub(page, "30d")).toHaveText("1.8k tokens · 2 turns");
  await expect(tileValue(page, "today")).toHaveText("—");
  await expect(tileSub(page, "today")).toHaveText("600 tokens · 1 turn");
  await expect(cacheValue(page)).toHaveText("—");
  await screenshot(page, "legacy-usage-backfilled", "backfilled");

  evidence("legacy-usage-backfilled", {
    test: "legacy-usage-backfilled",
    fillerTurns: FILLER_TURNS,
    projectedRows: all.length,
    computingSeen: true,
    computingCleared: true,
    legacyCostNull: true,
    legacyCacheNull: true,
    tokens30d: 1800,
    turns30d: 2,
  });
});

test("usage-after-server-respawn", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page } = await chatApp();
  const chatPanelId = (await draftPanels(page).first().getAttribute("data-panel-id"))!;
  await press(page, "Meta+Backslash");
  await expect(draftPanels(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await page.keyboard.press("Meta+KeyU");
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  const { endDay } = await rendererDay(page);
  const pid = await serverPid(page);
  await screenshot(page, "usage-after-server-respawn", "ready");
  process.kill(pid, "SIGKILL");
  await expect(usagePanel(page)).toHaveAttribute("data-state", "stale", { timeout: RECONNECT_TIMEOUT_MS });
  await screenshot(page, "usage-after-server-respawn", "stale");
  await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: RECONNECT_TIMEOUT_MS });
  expect(await serverPid(page)).not.toBe(pid);
  await screenshot(page, "usage-after-server-respawn", "ready-again");

  const chat = panelById(page, chatPanelId);
  await chat.getByTestId("composer-input").fill("usage-basic");
  await chat.getByTestId("composer-send").click();
  await expect(chat.getByTestId("turn-usage")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(barOf(page, endDay)).toHaveAttribute("data-tokens", "1545", { timeout: LIVE_UPDATE_MAX_MS });
  await expect(tileValue(page, "today")).toHaveText("$0.01");
  await screenshot(page, "usage-after-server-respawn", "live-after-respawn");
});

/** Every `.claude/projects` / `.jsonl` match in the built bundles, with ~40 chars of context. */
function transcriptMentions(): { file: string; context: string }[] {
  const out: { file: string; context: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      const text = readFileSync(path, "latin1");
      for (const m of text.matchAll(TRANSCRIPT_PATTERN)) {
        const at = m.index ?? 0;
        out.push({ file: path, context: text.slice(Math.max(0, at - 40), at + m[0].length + 40) });
      }
    }
  };
  for (const dir of BUNDLE_DIRS) walk(join(repoRoot, dir));
  return out;
}

test("usage-ignores-claude-transcripts", async () => {
  test.setTimeout(LONG_TEST_MS);
  const home = mkdtempSync(join(tmpdir(), "aftermath-home-"));
  tempDirs.push(home);
  const project = join(home, ".claude/projects/x");
  mkdirSync(project, { recursive: true });
  const bait = {
    type: "assistant",
    sessionId: "bait",
    message: {
      model: "claude-sonnet-4-6",
      usage: { input_tokens: BAIT_TOKENS, output_tokens: BAIT_TOKENS, cache_read_input_tokens: BAIT_TOKENS },
    },
    costUSD: 999.99,
  };
  writeFileSync(join(project, "bait.jsonl"), JSON.stringify(bait) + "\n");

  const launched = await launch(undefined, { HOME: home });
  const page = launched.page;
  await openUsageReady(page);
  await expect(page.getByTestId("usage-empty")).toBeVisible();
  await expect(tileValue(page, "30d")).toHaveText("$0.00");
  await expect(tileSub(page, "30d")).toHaveText("0 tokens · 0 turns");
  expect(usageRows(launched.dataDir)).toHaveLength(0);
  await screenshot(page, "usage-ignores-claude-transcripts", "empty-despite-bait");

  const mentions = transcriptMentions();
  const foreign = mentions.filter((m) => !ALLOWED_MENTIONS.some((allowed) => m.context.includes(allowed)));
  expect(foreign).toEqual([]);
  evidence("usage-ignores-claude-transcripts", {
    test: "usage-ignores-claude-transcripts",
    baitTokens: BAIT_TOKENS,
    panelEmpty: true,
    projectedRows: 0,
    bundleMatches: mentions.length,
    bundleMatchesAllowed: mentions.length - foreign.length,
    bundleMatchesThatNameTranscripts: foreign.length,
  });
});

/** `db/usage.ts`'s `totalsColumns`, verbatim, so the plans below are the repository's own SQL. */
const totalsColumns = (p: string, cond = "1", turn = "u.turn_id") => `
  COUNT(DISTINCT CASE WHEN ${cond} THEN ${turn} END) AS ${p}turns,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.input_tokens END), 0) AS ${p}inp,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.output_tokens END), 0) AS ${p}outp,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.cache_read_tokens END), 0) AS ${p}cread,
  COALESCE(SUM(CASE WHEN ${cond} AND u.cache_read_tokens IS NOT NULL THEN u.input_tokens END), 0) AS ${p}cknown,
  SUM(CASE WHEN ${cond} THEN u.cost_usd END) AS ${p}cost,
  COUNT(DISTINCT CASE WHEN ${cond} AND u.cost_usd IS NULL THEN ${turn} END) AS ${p}unk`;
const TOTAL_KEYS = 7;

test("query-plans-use-usage-indexes", async () => {
  test.setTimeout(LONG_TEST_MS);
  const { page, launched, dataDir, tz, endDay } = await seededApp(SMALL_SEED);
  await openUsageReady(page);
  await screenshot(page, "query-plans-use-usage-indexes", "seeded-panel");
  await closeApp(launched);

  const startOf = (offset: number) => Date.parse(localTimeIso(tz, addDaysTo(endDay, offset), 0));
  const end = startOf(1);
  const days = Array.from({ length: USAGE_DAYS }, (_, i) => {
    const day = addDaysTo(endDay, i - (USAGE_DAYS - 1));
    return [day, startOf(i - (USAGE_DAYS - 1)), startOf(i - (USAGE_DAYS - 2))] as const;
  });
  const statements: PlanStatement[] = [
    {
      name: "tiles",
      sql: `SELECT ${totalsColumns("d_", "u.at_ms >= ?")}, ${totalsColumns("w_", "u.at_ms >= ?")},
        ${totalsColumns("m_")}
      FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?`,
      params: [
        ...Array<number>(TOTAL_KEYS).fill(startOf(0)),
        ...Array<number>(TOTAL_KEYS).fill(startOf(-6)),
        startOf(-29),
        end,
      ],
    },
    {
      name: "daily",
      sql: `WITH days(day, s, e) AS (VALUES ${days.map(() => "(?, ?, ?)").join(", ")})
      SELECT d.day AS day, ${totalsColumns("")}
      FROM days d LEFT JOIN usage_turns u ON u.at_ms >= d.s AND u.at_ms < d.e
      GROUP BY d.day ORDER BY MIN(d.s)`,
      params: days.flat(),
    },
    {
      name: "byProject",
      sql: `SELECT g.*, p.name AS name FROM (
        SELECT u.project_id AS projectId, ${totalsColumns("")}
        FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?
        GROUP BY u.project_id) g
      JOIN projects p ON p.id = g.projectId`,
      params: [startOf(-29), end],
    },
    {
      name: "byModel",
      sql: `SELECT u.agent AS agent, u.model AS model, ${totalsColumns("", "1", "t.turn_id")}
      FROM usage_models u JOIN usage_turns t ON t.thread_id = u.thread_id AND t.seq = u.seq
      WHERE u.at_ms >= ? AND u.at_ms < ?
      GROUP BY u.agent, u.model`,
      params: [startOf(-29), end],
    },
    {
      name: "topThreads",
      sql: `SELECT g.*, t.title AS title, t.project_id AS projectId, p.name AS projectName FROM (
        SELECT u.thread_id AS threadId, ${totalsColumns("")}
        FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?
        GROUP BY u.thread_id
        ORDER BY COALESCE(SUM(u.cost_usd), 0) DESC, SUM(u.input_tokens) + SUM(u.output_tokens) DESC,
          u.thread_id ASC
        LIMIT ?) g
      JOIN threads t ON t.id = g.threadId
      JOIN projects p ON p.id = t.project_id`,
      params: [startOf(-29), end, 10],
    },
    {
      name: "baselineFor",
      sql: `SELECT cumulative FROM usage_turns
      WHERE thread_id = ? AND session_id = ? ORDER BY seq DESC LIMIT 1`,
      params: ["t", "s"],
    },
  ];
  const plans = explainPlans(dataDir, statements);
  const expectedIndex: Record<string, RegExp> = {
    tiles: /USING COVERING INDEX usage_turns_at/,
    daily: /USING COVERING INDEX usage_turns_at/,
    byProject: /USING COVERING INDEX usage_turns_at/,
    byModel: /USING COVERING INDEX usage_models_at/,
    topThreads: /USING COVERING INDEX usage_turns_at/,
    baselineFor: /USING INDEX usage_turns_session/,
  };
  const verdicts: Record<string, { usesIndex: boolean; unindexedUsageScans: number }> = {};
  for (const s of statements) {
    const lines = plans[s.name]!;
    // `u` is the alias every repository statement gives `usage_turns` / `usage_models`.
    const bareScans = lines.filter((l) => /^SCAN (u|usage_turns|usage_models)\b/.test(l) && !/USING .*INDEX/.test(l));
    verdicts[s.name] = { usesIndex: lines.some((l) => expectedIndex[s.name]!.test(l)), unindexedUsageScans: bareScans.length };
  }
  for (const s of statements) {
    expect(verdicts[s.name], `${s.name}: ${plans[s.name]!.join(" | ")}`).toEqual({ usesIndex: true, unindexedUsageScans: 0 });
  }
  evidence("query-plans-use-usage-indexes", { test: "query-plans-use-usage-indexes", plans, verdicts });
});
