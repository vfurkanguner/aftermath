import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { PERF_TAG } from "./helpers/report";
import { panelOf, press, sendIn, tabOf } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { addProject, makeGitRepo } from "./helpers/project";
import { openSteps } from "./helpers/steps";
import { onlyProjectId, replyHeading, seedLongThread } from "./helpers/seed";
import {
  LONG_FIXTURE,
  LONG_H2,
  LONG_PRE,
  LONG_TABLES,
  launchPerf,
  perfReporter,
  rendererDiagnostics,
  serverDiagnostics,
  type RendererDiagnostics,
} from "./helpers/perf";

/*
 * Task 7 (phase 4b): the web data layer, on the real built app (hidden windows).
 *  - notify-without-frames: with `requestAnimationFrame` never calling back, the batched
 *    notify still flushes on its `NOTIFY_MAX_DELAY_MS` timer, so the reply keeps growing.
 *  - hidden-panel-releases-and-resumes: a hidden tab releases its server stream after
 *    `STREAM_RELEASE_DELAY_MS` and, shown again, resumes from its last seq with nothing
 *    missing and nothing doubled.
 *  - idle-views-evicted: closed threads' views are kept up to `IDLE_VIEWS_MAX`, the rest are
 *    dropped, and a dropped one replays in full when reopened.
 *  - approval-follows-its-tool-call: an agent that asks for approval in the same tick as it
 *    emits the tool call (the Claude SDK's order) still gets its tool call stored first.
 *  - view-caches-capped-by-bytes: idle views, hidden tabs' views and the media-path cache are
 *    bounded by bytes, not only by count; past the budget a view is trimmed to its tail rather
 *    than emptied (bug 2026-12-15), and a trimmed tab rebuilds the whole thread on re-show.
 * Phase 2's lost-reply scenario (`awaitUserMessage`) is owned by its phase-2 test and Task 8's run.
 */

const { screenshot, record, writeReport, evidence } = perfReporter;

// Mirrors of `apps/web/src/data/use-thread.ts` (the spec does not import app modules).
const NOTIFY_MAX_DELAY_MS = 100;
const IDLE_VIEWS_MAX = 8;
const STREAM_RELEASE_DELAY_MS = 10_000;
const IDLE_VIEWS_MAX_BYTES = 4 * 1024 * 1024;
const HIDDEN_VIEWS_MAX_BYTES = 8 * 1024 * 1024;
// Mirrors of `apps/web/src/media/agent-media.tsx`.
const MEDIA_PATHS_MAX_TEXTS = 256;
const MEDIA_PATHS_MAX_BYTES = 1024 * 1024;
/**
 * view-caches-capped-by-bytes: threads of about 2.4 MB each (300 turns of 4000 characters, as
 * UTF-16): one fits the idle budget and two do not; five hidden tabs overrun the hidden budget
 * (the most recently hidden one is kept whole and not counted, so four are).
 */
const BIG_THREADS = 6;
const BIG_SEED = { turns: 300, replyChars: 4_000, deltaChars: 400, mediaEvery: 10 } as const;
/** Opening and scrolling a big thread on a loaded host. */
const BIG_OPEN_TIMEOUT_MS = 30_000;
const CAPS_TEST_TIMEOUT_MS = 300_000;

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const STREAM_DONE_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 180_000;
/** Past the release delay, so the hidden panel's release has certainly run. */
const RELEASE_SETTLE_MS = 1_000;
/** How long the reply's growth is sampled while frames are starved. */
const GROWTH_WINDOW_MS = 3_000;
/** The sampler's own tick (a timer, not a frame). */
const GROWTH_SAMPLE_MS = 10;
/** Growth must keep coming within this many ms while frames are starved. */
const GROWTH_GAP_MAX_MS = 2 * NOTIFY_MAX_DELAY_MS;
/** Unblocked growth gaps the window must hold for the bound to mean anything (3 s / 200 ms ≈ 15). */
const MIN_CLEAN_GAPS = 10;
const OPENED_THREADS = 12;
const DB_FILE = "aftermath.db";
/** `makeGitRepo`'s file, which the `edit-inside` fixture would edit if it were approved. */
const EDITED_FILE = "src/app.ts";
const EDITED_FILE_BEFORE = "export const a = 1;\n";
/** How long the test tries a stale approve click right after the re-show. */
const STALE_CLICK_MS = 1_000;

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

/** Task 7 added `retained` and `idle` to the renderer's thread counts. */
type ThreadCounts = RendererDiagnostics["threads"] & { retained: number; idle: number };
const threadCounts = async (page: Page): Promise<ThreadCounts> =>
  (await rendererDiagnostics(page)).threads as ThreadCounts;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

async function appWithProject(): Promise<Launched & { repo: string }> {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const launched = await launchPerf({ dataDir });
  apps.push(launched);
  await connected(launched.page);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  return { ...launched, repo };
}

const draftPanels = (page: Page): Locator => page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const assistantIn = (panel: Locator): Locator => panel.getByTestId("message-assistant").last();

async function completedIn(panel: Locator, timeout = UI_TIMEOUT_MS): Promise<void> {
  await expect(panel.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
    timeout,
  });
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout });
  await openSteps(panel);
}

/** Sends in the one visible draft; the thread it became. */
async function startInDraft(page: Page, text: string): Promise<string> {
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const panelId = (await draftPanels(page).getAttribute("data-panel-id"))!;
  const panel = page.locator(`[data-testid="chat-panel"][data-panel-id="${panelId}"]`);
  await sendIn(panel, text);
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  return (await panel.getAttribute("data-thread-id"))!;
}

/** Sends `echo <x>` in the one visible draft and waits for the reply. */
async function echoThread(page: Page, text: string): Promise<string> {
  const threadId = await startInDraft(page, text);
  await expect(assistantIn(panelOf(page, threadId))).toHaveText(`You said: ${text}`, { timeout: UI_TIMEOUT_MS });
  await completedIn(panelOf(page, threadId));
  return threadId;
}

/** The finished `LONG_FIXTURE` reply: its opening line and its absolute block counts. */
async function expectLongReply(panel: Locator, prompt: string): Promise<void> {
  const reply = assistantIn(panel);
  await expect(reply).toContainText(`Long ${prompt}:`, { timeout: UI_TIMEOUT_MS });
  await expect(reply.locator("h2")).toHaveCount(LONG_H2, { timeout: UI_TIMEOUT_MS });
  await expect(reply.locator("pre")).toHaveCount(LONG_PRE, { timeout: UI_TIMEOUT_MS });
  await expect(reply.locator("table")).toHaveCount(LONG_TABLES, { timeout: UI_TIMEOUT_MS });
}

test("notify-without-frames", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page } = await appWithProject();
  // Frames stop for good: rAF is replaced by one that never calls back (and counts its calls).
  await page.evaluate(() => {
    const w = window as unknown as {
      __realRaf?: typeof requestAnimationFrame;
      __starvedRafCalls?: number;
    };
    w.__realRaf = window.requestAnimationFrame;
    w.__starvedRafCalls = 0;
    window.requestAnimationFrame = () => {
      w.__starvedRafCalls = (w.__starvedRafCalls ?? 0) + 1;
      return w.__starvedRafCalls;
    };
  });
  const prompt = `${LONG_FIXTURE} n`;
  const threadId = await startInDraft(page, prompt);
  const panel = panelOf(page, threadId);
  await expect(assistantIn(panel)).toContainText(`Long ${prompt}:`, { timeout: UI_TIMEOUT_MS });

  // Timer-driven sampling of the reply's length, inside the page: the gaps between growths.
  // A gap that overlaps long tasks (rendering blocked the main thread, so no timer could fire)
  // may exceed the notify bound only by those tasks' total duration; every other gap is held to it.
  const growth = await panel.evaluate(
    (root, { windowMs, sampleMs }) =>
      new Promise<{
        samples: number;
        growths: number;
        gapsMs: number[];
        blockedGaps: { gapMs: number; longTaskMs: number }[];
        longTasksMs: number[];
        firstLength: number;
        lastLength: number;
      }>((resolve) => {
        const longTasks: { start: number; end: number }[] = [];
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longTasks.push({ start: entry.startTime, end: entry.startTime + entry.duration });
          }
        });
        observer.observe({ type: "longtask" });
        const spans: { from: number; to: number }[] = [];
        const lengthNow = () => {
          const replies = root.querySelectorAll('[data-testid="message-assistant"]');
          return replies[replies.length - 1]?.textContent?.length ?? 0;
        };
        const start = performance.now();
        const firstLength = lengthNow();
        let last = firstLength;
        let lastGrowthAt = start;
        let samples = 0;
        const tick = setInterval(() => {
          samples += 1;
          const now = performance.now();
          const length = lengthNow();
          if (length > last) {
            spans.push({ from: lastGrowthAt, to: now });
            lastGrowthAt = now;
            last = length;
          }
          if (now - start < windowMs) return;
          clearInterval(tick);
          // Long-task entries are delivered asynchronously: read them after the window.
          setTimeout(() => {
            for (const entry of observer.takeRecords()) {
              longTasks.push({ start: entry.startTime, end: entry.startTime + entry.duration });
            }
            observer.disconnect();
            /** Total duration of the long tasks overlapping the gap (0: unblocked). */
            const blockedFor = (g: { from: number; to: number }) =>
              longTasks.filter((t) => t.start < g.to && t.end > g.from).reduce((sum, t) => sum + (t.end - t.start), 0);
            const blocked = (g: { from: number; to: number }) => blockedFor(g) > 0;
            resolve({
              samples,
              growths: spans.length,
              gapsMs: spans.filter((g) => !blocked(g)).map((g) => Math.round(g.to - g.from)),
              blockedGaps: spans
                .filter(blocked)
                .map((g) => ({ gapMs: Math.round(g.to - g.from), longTaskMs: Math.round(blockedFor(g)) })),
              longTasksMs: longTasks.map((t) => Math.round(t.end - t.start)),
              firstLength,
              lastLength: last,
            });
          }, sampleMs);
        }, sampleMs);
      }),
    { windowMs: GROWTH_WINDOW_MS, sampleMs: GROWTH_SAMPLE_MS },
  );
  await screenshot(page, "notify-without-frames", "streaming-without-frames");
  // The turn was still streaming over the whole window: growth gaps measure the notify.
  await expect(rowOf(page, threadId)).toHaveAttribute("data-status", "running");
  const starved = await page.evaluate(() => (window as unknown as { __starvedRafCalls?: number }).__starvedRafCalls ?? 0);

  await expect(rowOf(page, threadId)).toHaveAttribute("data-status", "idle", { timeout: STREAM_DONE_TIMEOUT_MS });
  await completedIn(panel, STREAM_DONE_TIMEOUT_MS);
  await expectLongReply(panel, prompt);
  await screenshot(page, "notify-without-frames", "completed-without-frames");
  await page.evaluate(() => {
    const w = window as unknown as { __realRaf?: typeof requestAnimationFrame };
    if (w.__realRaf) window.requestAnimationFrame = w.__realRaf;
  });
  evidence("notify-without-frames", {
    test: "notify-without-frames",
    notifyMaxDelayMs: NOTIFY_MAX_DELAY_MS,
    growthGapMaxMs: GROWTH_GAP_MAX_MS,
    starvedRafCalls: starved,
    growth,
    counts: { h2: LONG_H2, pre: LONG_PRE, tables: LONG_TABLES },
  });
  // The stub was really in the way (the app asked for frames and got none).
  expect(starved).toBeGreaterThan(0);
  expect(growth.growths).toBeGreaterThan(1);
  expect(growth.lastLength).toBeGreaterThan(growth.firstLength);
  // Most of the window is unblocked, and there the reply grows at least every 2 × NOTIFY_MAX_DELAY_MS.
  expect(growth.gapsMs.length).toBeGreaterThanOrEqual(MIN_CLEAN_GAPS);
  expect(Math.max(...growth.gapsMs)).toBeLessThanOrEqual(GROWTH_GAP_MAX_MS);
  for (const g of growth.blockedGaps) expect(g.gapMs).toBeLessThanOrEqual(g.longTaskMs + GROWTH_GAP_MAX_MS);
});

test("hidden-panel-releases-and-resumes", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page } = await appWithProject();
  const b = await echoThread(page, "echo b");
  // A opens as a second tab in B's group and starts the long reply there.
  await page.getByTestId("new-chat").click();
  const prompt = `${LONG_FIXTURE} h`;
  const a = await startInDraft(page, prompt);
  await expect(page.getByTestId("dock-group")).toHaveCount(1);
  await expect(page.getByTestId("dock-tab")).toHaveCount(2);
  await expect(assistantIn(panelOf(page, a))).toContainText(`Long ${prompt}:`, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "hidden-panel-releases-and-resumes", "a-streaming");

  await tabOf(page, b).click();
  const hiddenAt = Date.now();
  await expect(tabOf(page, b)).toHaveAttribute("data-active", "true", { timeout: UI_TIMEOUT_MS });
  await expect(panelOf(page, a)).toHaveCount(0);
  const before = { server: await serverDiagnostics(page, false), renderer: await rendererDiagnostics(page) };
  await sleep(Math.max(0, hiddenAt + STREAM_RELEASE_DELAY_MS + RELEASE_SETTLE_MS - Date.now()));
  // A's turn is still running: it was released mid-turn, so the re-show must resume it.
  const runningAtRelease = await rowOf(page, a).getAttribute("data-status");
  const released = { server: await serverDiagnostics(page, false), renderer: await rendererDiagnostics(page) };
  await screenshot(page, "hidden-panel-releases-and-resumes", "a-released");

  await expect(rowOf(page, a)).toHaveAttribute("data-status", "idle", { timeout: STREAM_DONE_TIMEOUT_MS });
  await tabOf(page, a).click();
  const panel = panelOf(page, a);
  await expect(panel).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completedIn(panel, UI_TIMEOUT_MS);
  await expectLongReply(panel, prompt);
  await expect(panel.getByTestId("message-assistant")).toHaveCount(1);
  await expect(panel.locator("[data-turn-state]")).toHaveCount(1);
  const shown = { server: await serverDiagnostics(page, false), renderer: await rendererDiagnostics(page) };
  await screenshot(page, "hidden-panel-releases-and-resumes", "a-shown-complete");

  evidence("hidden-panel-releases-and-resumes", {
    test: "hidden-panel-releases-and-resumes",
    streamReleaseDelayMs: STREAM_RELEASE_DELAY_MS,
    aStatusAtRelease: runningAtRelease,
    hidden: { hubSubscribers: before.server.hub.subscribers, threads: before.renderer.threads },
    released: { hubSubscribers: released.server.hub.subscribers, threads: released.renderer.threads },
    shown: { hubSubscribers: shown.server.hub.subscribers, threads: shown.renderer.threads },
    assistantMessages: await panel.getByTestId("message-assistant").count(),
  });
  expect(runningAtRelease).toBe("running");
  // Right after the switch both streams still run; past the delay only B's is left.
  expect(before.server.hub.subscribers).toBe(2);
  expect(released.server.hub.subscribers).toBe(1);
  expect(released.renderer.threads.live).toBe(1);
  // Shown again, A streams again.
  expect(shown.renderer.threads.live).toBe(2);
});

test("idle-views-evicted", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page } = await appWithProject();
  const threads: string[] = [];
  for (let i = 0; i < OPENED_THREADS; i++) {
    if (i > 0) await page.getByTestId("new-chat").click();
    threads.push(await echoThread(page, `echo v${i}`));
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  }
  const closed = await threadCounts(page);
  await screenshot(page, "idle-views-evicted", "all-closed");

  // The first thread is the least recently used: its view was dropped, so this is a full replay.
  const first = threads[0]!;
  await rowOf(page, first).click();
  const panel = panelOf(page, first);
  await expect(assistantIn(panel)).toHaveText("You said: echo v0", { timeout: UI_TIMEOUT_MS });
  await completedIn(panel);
  const reopened = await threadCounts(page);
  await screenshot(page, "idle-views-evicted", "first-reopened");

  evidence("idle-views-evicted", {
    test: "idle-views-evicted",
    opened: OPENED_THREADS,
    idleViewsMax: IDLE_VIEWS_MAX,
    closed,
    reopened,
  });
  // Exactly the LRU's capacity: views are kept (not 0) and evicted past the limit (not 12).
  expect(closed.entries).toBe(Math.min(OPENED_THREADS, IDLE_VIEWS_MAX));
  expect(closed.live).toBe(0);
  expect(closed.retained).toBe(0);
  expect(closed.idle).toBe(closed.entries);
  expect(reopened.retained).toBe(1);
  expect(reopened.live).toBe(1);
});

/** The pending `approval-request`'s id, read from the database (the DOM does not carry it). */
function pendingRequestId(dataDir: string, threadId: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const row = db
      .prepare(
        "SELECT json_extract(body, '$.requestId') AS requestId FROM messages WHERE thread_id = ? AND type = 'approval-request' ORDER BY seq DESC LIMIT 1",
      )
      .get(threadId) as { requestId: string } | undefined;
    expect(row?.requestId).toBeTruthy();
    return row!.requestId;
  } finally {
    db.close();
  }
}

test("released-approval-resumes-settled", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page, dataDir, repo } = await appWithProject();
  const b = await echoThread(page, "echo b");
  // A: a second tab in B's group, in ask mode, stops at an approval card.
  await page.getByTestId("new-chat").click();
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await draftPanels(page).getByTestId("permission-toggle").click();
  await expect(draftPanels(page).getByTestId("permission-toggle")).toHaveText("Ask");
  const a = await startInDraft(page, "edit-inside");
  await expect(panelOf(page, a).getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(panelOf(page, a).getByTestId("approval-approve")).toBeVisible();
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "awaiting-approval", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "released-approval-resumes-settled", "card-pending");

  // Hidden past the release delay: A's stream is released while its approval is pending.
  await tabOf(page, b).click();
  const hiddenAt = Date.now();
  await expect(panelOf(page, a)).toHaveCount(0);
  await sleep(Math.max(0, hiddenAt + STREAM_RELEASE_DELAY_MS + RELEASE_SETTLE_MS - Date.now()));
  const released = await threadCounts(page);
  expect(released.live).toBe(1);
  // The pending approval survived the release; it is denied elsewhere while A is released.
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "awaiting-approval");
  const denied = await rawRpc(page, "RespondToApproval", {
    threadId: a,
    requestId: pendingRequestId(dataDir, a),
    decision: "deny",
  });
  expect(denied.ok).toBe(true);
  await expect(rowOf(page, a)).toHaveAttribute("data-status", "idle", { timeout: UI_TIMEOUT_MS });

  // Shown again. The first frame may still hold the release-time card: an approve clicked
  // there must change nothing (the server answers ApprovalNotPending, which is ignored).
  await tabOf(page, a).click();
  const panel = panelOf(page, a);
  const stale = panel.getByTestId("approval-approve");
  let staleClicked = false;
  try {
    await stale.click({ timeout: STALE_CLICK_MS });
    staleClicked = true;
  } catch {
    // The replay landed first: no button was left to click.
  }
  // Once the replay lands: the card is settled as denied, with no buttons, and the turn ended.
  await completedIn(panel);
  await expect(panel.getByTestId("approval-decision")).toHaveText("Denied", { timeout: UI_TIMEOUT_MS });
  await expect(panel.getByTestId("approval-approve")).toHaveCount(0);
  await expect(panel.getByTestId("approval-deny")).toHaveCount(0);
  await expect(panel.getByTestId("approval-card")).toHaveCount(1);
  await expect(panel.getByTestId("tool-row")).toHaveAttribute("data-state", "error", { timeout: UI_TIMEOUT_MS });
  await completedIn(panel);
  const shown = await threadCounts(page);
  await screenshot(page, "released-approval-resumes-settled", "shown-denied");
  // Nothing the stale click could have done: no error, the file untouched, no new turn.
  await expect(page.getByTestId("sidebar-error")).toHaveCount(0);
  const fileAfter = readFileSync(join(repo, EDITED_FILE), "utf8");
  await expect(panel.locator("[data-turn-state]")).toHaveCount(1);

  evidence("released-approval-resumes-settled", {
    test: "released-approval-resumes-settled",
    streamReleaseDelayMs: STREAM_RELEASE_DELAY_MS,
    released,
    shown,
    staleApproveClicked: staleClicked,
    fileUnchanged: fileAfter === EDITED_FILE_BEFORE,
  });
  expect(fileAfter).toBe(EDITED_FILE_BEFORE);
  expect(shown.live).toBe(2);
});

/** Every stored row of `threadId`, in seq order: its type and, for tool rows, the tool call id. */
function storedRows(dataDir: string, threadId: string): { seq: number; type: string; toolCallId: string | null }[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT seq, type, json_extract(body, '$.toolCallId') AS toolCallId FROM messages WHERE thread_id = ? ORDER BY seq",
      )
      .all(threadId) as { seq: number; type: string; toolCallId: string | null }[];
  } finally {
    db.close();
  }
}

test("approval-follows-its-tool-call", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page, dataDir } = await appWithProject();
  // Ask mode, and the `tool-race` fixture: the scripted agent asks for approval in the same tick
  // as it emits the tool call, before the engine pulled the call (the Claude SDK's order).
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await draftPanels(page).getByTestId("permission-toggle").click();
  await expect(draftPanels(page).getByTestId("permission-toggle")).toHaveText("Ask");
  const threadId = await startInDraft(page, "tool-race");
  const panel = panelOf(page, threadId);
  await expect(panel.getByTestId("approval-card")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(rowOf(page, threadId)).toHaveAttribute("data-status", "awaiting-approval", { timeout: UI_TIMEOUT_MS });
  const pending = storedRows(dataDir, threadId);
  await screenshot(page, "approval-follows-its-tool-call", "card-pending");

  await panel.getByTestId("approval-approve").click();
  await completedIn(panel);
  await expect(assistantIn(panel)).toContainText("The build is done.");
  await expect(panel.getByTestId("tool-row")).toHaveAttribute("data-state", "done", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "approval-follows-its-tool-call", "approved");
  const done = storedRows(dataDir, threadId);

  const call = pending.find((r) => r.type === "tool-call");
  const ask = pending.find((r) => r.type === "approval-request");
  evidence("approval-follows-its-tool-call", {
    test: "approval-follows-its-tool-call",
    pendingOrder: pending.map((r) => r.type),
    finalOrder: done.map((r) => r.type),
  });
  expect(call, "the tool call is stored before the card shows").toBeDefined();
  expect(ask).toBeDefined();
  expect(ask!.toolCallId).toBe(call!.toolCallId);
  // The order is permanent history: the call precedes its approval. Nothing but the session
  // comes before the call, so no earlier write can hold the gate back by luck (an open delta
  // window used to).
  expect(call!.seq).toBeLessThan(ask!.seq);
  // On screen too: the tool row comes before its approval card.
  const order = await panel.evaluate((root) =>
    [...root.querySelectorAll('[data-testid="tool-row"], [data-testid="approval-card"]')].map((el) =>
      el.getAttribute("data-testid"),
    ),
  );
  expect(order).toEqual(["tool-row", "approval-card"]);
});

/** The last reply of `threadId`'s panel is on screen: the open (or the replay after a re-show) landed. */
async function lastReplyShown(page: Page, threadId: string, turns: number): Promise<void> {
  const panel = panelOf(page, threadId);
  await expect(panel.locator("h2", { hasText: replyHeading(turns) })).toBeVisible({ timeout: BIG_OPEN_TIMEOUT_MS });
  await expect(panel.locator("[data-virtual-turns] > [aria-setsize]").first()).toHaveAttribute(
    "aria-setsize",
    String(turns),
  );
}

test("view-caches-capped-by-bytes", async () => {
  test.setTimeout(CAPS_TEST_TIMEOUT_MS);
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const setup = await launchPerf({ dataDir });
  apps.push(setup);
  await connected(setup.page);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(setup, repo);
  await setup.app.close();
  const projectId = onlyProjectId(dataDir);
  const threads = Array.from({ length: BIG_THREADS }, () => seedLongThread(dataDir, { projectId, ...BIG_SEED }).threadId);

  const launched = await launchPerf({ dataDir });
  apps.push(launched);
  const { page } = launched;
  await connected(page);
  while ((await page.getByTestId("dock-tab").count()) > 0) await press(page, "Meta+KeyW");
  for (const t of threads) await expect(rowOf(page, t)).toBeVisible({ timeout: UI_TIMEOUT_MS });

  // 1. Idle views: each thread opened and closed in turn. Five views are fewer than
  //    IDLE_VIEWS_MAX, so only the byte budget can drop any.
  const idleAfterEach: { idle: number; idleBytes: number; idleTrimmed: number; entries: number }[] = [];
  for (const t of threads) {
    await rowOf(page, t).click();
    await lastReplyShown(page, t, BIG_SEED.turns);
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
    const c = await threadCounts(page);
    idleAfterEach.push({ idle: c.idle, idleBytes: c.idleBytes, idleTrimmed: c.idleTrimmed, entries: c.entries });
  }
  await screenshot(page, "view-caches-capped-by-bytes", "all-closed");

  // 2. Hidden tabs: all five opened as tabs of one group, so four are hidden.
  const hiddenAfterEach: { hidden: number; hiddenBytes: number; hiddenTrimmed: number; hiddenDropped: number }[] = [];
  for (const t of threads) {
    await rowOf(page, t).click();
    await expect(tabOf(page, t)).toHaveAttribute("data-active", "true", { timeout: UI_TIMEOUT_MS });
    await lastReplyShown(page, t, BIG_SEED.turns);
    const c = await threadCounts(page);
    hiddenAfterEach.push({
      hidden: c.hidden,
      hiddenBytes: c.hiddenBytes,
      hiddenTrimmed: c.hiddenTrimmed,
      hiddenDropped: c.hiddenDropped,
    });
  }
  const allHidden = hiddenAfterEach.at(-1)!;
  // The least recently hidden tab was trimmed to its tail; shown again, it rebuilds the whole
  // thread behind the tail and lands at its end (all 300 turns counted).
  await tabOf(page, threads[0]!).click();
  await lastReplyShown(page, threads[0]!, BIG_SEED.turns);
  const reshown = await threadCounts(page);
  await screenshot(page, "view-caches-capped-by-bytes", "dropped-tab-reshown");

  // 3. The media-path cache: scrolling the shown thread to its top mounts every turn once.
  const panel = panelOf(page, threads[0]!);
  await panel.evaluate(
    (rootEl) =>
      new Promise<void>((done) => {
        const scroller = rootEl.querySelector<HTMLElement>(".turn-scroll");
        if (scroller === null) throw new Error("no turn scroller");
        const step = (): void => {
          scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight * 2);
          if (scroller.scrollTop === 0) done();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
  await expect(panel.getByText("turn 001", { exact: true })).toBeVisible({ timeout: BIG_OPEN_TIMEOUT_MS });
  const media = (await rendererDiagnostics(page)).mediaPaths;
  await screenshot(page, "view-caches-capped-by-bytes", "scrolled-to-top");

  evidence("view-caches-capped-by-bytes", {
    test: "view-caches-capped-by-bytes",
    seed: BIG_SEED,
    threads: BIG_THREADS,
    budgets: {
      idleViewsMax: IDLE_VIEWS_MAX,
      idleViewsMaxBytes: IDLE_VIEWS_MAX_BYTES,
      hiddenViewsMaxBytes: HIDDEN_VIEWS_MAX_BYTES,
      mediaPathsMaxTexts: MEDIA_PATHS_MAX_TEXTS,
      mediaPathsMaxBytes: MEDIA_PATHS_MAX_BYTES,
    },
    idleAfterEach,
    hiddenAfterEach,
    reshown: {
      hidden: reshown.hidden,
      hiddenBytes: reshown.hiddenBytes,
      hiddenTrimmed: reshown.hiddenTrimmed,
      hiddenDropped: reshown.hiddenDropped,
    },
    mediaPaths: media,
  });
  // Idle: never over the byte budget, and it is the bytes (not the count) that trimmed views to a tail.
  for (const c of idleAfterEach) expect(c.idleBytes).toBeLessThanOrEqual(IDLE_VIEWS_MAX_BYTES);
  expect(idleAfterEach.at(-1)!.idle).toBeGreaterThan(0);
  expect(idleAfterEach.at(-1)!.idleTrimmed).toBeGreaterThan(0);
  // Hidden: never over the byte budget, and at least one hidden tab was trimmed, none emptied.
  for (const c of hiddenAfterEach) expect(c.hiddenBytes).toBeLessThanOrEqual(HIDDEN_VIEWS_MAX_BYTES);
  expect(allHidden.hiddenTrimmed).toBeGreaterThan(0);
  expect(allHidden.hiddenDropped).toBe(0);
  expect(allHidden.hidden).toBe(BIG_THREADS - 1);
  expect(allHidden.hiddenBytes).toBeGreaterThan(0);
  // Showing the trimmed tab rebuilt it (its last reply is on screen above) and hid the tab that
  // was shown: the budget then trimmed the next least recently hidden one instead.
  expect(reshown.hidden).toBe(BIG_THREADS - 1);
  expect(reshown.hiddenDropped).toBe(0);
  expect(reshown.hiddenTrimmed).toBeGreaterThan(0);
  expect(reshown.hiddenBytes).toBeLessThanOrEqual(HIDDEN_VIEWS_MAX_BYTES);
  // Media paths: bounded by bytes before the count bound was reached.
  expect(media.bytes).toBeLessThanOrEqual(MEDIA_PATHS_MAX_BYTES);
  expect(media.entries).toBeGreaterThan(0);
  expect(media.entries).toBeLessThan(MEDIA_PATHS_MAX_TEXTS);
});
