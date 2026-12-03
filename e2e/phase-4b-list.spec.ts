import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { panelOf, press, sendIn, tabOf } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { seedMediaRepo } from "./helpers/media";
import { LONG_FIXTURE, LONG_H2, launchPerf } from "./helpers/perf";
import { addProject, makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";
import {
  LONG_THREAD_SEED,
  onlyProjectId,
  replyHeading,
  seedLongThread,
  turnText,
} from "./helpers/seed";

/*
 * Task 10 (phase 4b): the virtualized turn list, on the real built app (hidden windows).
 *  - long-thread-virtualizes: a 500-turn thread mounts only the turns near the viewport, opens
 *    at its end, reaches its first turn at scrollTop 0 and gets back to the end.
 *  - scrolled-up-stays-put-while-streaming: a reader scrolled up in a long thread is not moved
 *    by a turn streaming below, and the scroll button sticks the view to the bottom again.
 *  - short-thread-not-virtualized: under the threshold the list is today's plain list.
 *  - scroll-kept-across-tab-switch: a hidden tab's panel is detached from the document, which
 *    resets its scroll position; shown again it is back where the reader left it.
 */

const { screenshot, evidence, record, writeReport } = createReporter("phase-4b");

// Mirrors of `apps/web/src/chat/turn-list.tsx` (the spec does not import app modules).
const VIRTUALIZE_MIN_TURNS = 40;
const TURN_OVERSCAN = 4;
/** The brief's absolute ceiling on mounted replies in a virtualized thread. */
const MAX_MOUNTED_REPLIES = 30;
/** Mounted replies may be up to this multiple of (overscan + viewport turns + the last one). */
const MOUNTED_FACTOR = 2;

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const OPEN_TIMEOUT_MS = 30_000;
const STREAM_DONE_TIMEOUT_MS = 60_000;
const SEEDED_TEST_TIMEOUT_MS = 240_000;
const SHORT_THREAD_TURNS = 10;
const STREAM_FIXTURE = "stream-long";
/** Scrolled up this far (wheel) right after the send. */
const SCROLL_UP_PX = 3_000;
const SCROLL_UP_STEP_PX = 500;
/** `scrollTop` is sampled this often, for this long, after the scroll-up settled. */
const SAMPLE_EVERY_MS = 250;
const SAMPLE_WINDOW_MS = 5_000;
/** The scrolled-up view may move by at most this much in total over the window. */
const STAY_PUT_MAX_PX = 4;
/** Across a tab switch `scrollTop` may change by at most this much. */
const KEPT_SCROLL_MAX_PX = 4;
/** At the bottom: at most this far from it. */
const BOTTOM_SLACK_PX = 4;
/** The scroll position counts as settled once it has not changed for this many reads... */
const SETTLE_READS = 5;
/** ...taken this far apart. */
const SETTLE_READ_MS = 100;
/** While following a stream the view is checked this often. */
const FOLLOW_SAMPLE_MS = 100;
/** Scrolling to the top: wheel steps of this size, at most this many. */
const WHEEL_DELTA_Y = -2_500;
const MAX_WHEELS = 400;
const WHEEL_GAP_MS = 20;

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

// ---- helpers local to this spec ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, {
    timeout: CONNECT_TIMEOUT_MS,
  });

const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

/**
 * Reply `n`, the whole message. A seeded reply is taller than the viewport, so at the bottom of
 * the log its end shows and its `h2` is above the view: "Reply N is visible" is the message.
 */
const lastReplyOf = (panel: Locator, n: number): Locator =>
  panel
    .getByTestId("message-assistant")
    .filter({ has: panel.page().getByRole("heading", { name: replyHeading(n), exact: true }) });

/** Seeds a `turns`-turn thread into a fresh data dir, relaunches, and opens it in an empty dock. */
async function openSeeded(
  turns: number,
  overrides: { replyChars?: number; deltaChars?: number } = {},
): Promise<{ page: Page; panel: Locator; threadId: string }> {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  seedMediaRepo(repo);
  const first = await launchPerf({ dataDir });
  apps.push(first);
  await connected(first.page);
  await addProject(first, repo);
  await first.app.close();
  const { threadId } = seedLongThread(dataDir, {
    projectId: onlyProjectId(dataDir),
    ...LONG_THREAD_SEED,
    turns,
    ...overrides,
  });

  const launched = await launchPerf({ dataDir });
  apps.push(launched);
  const page = launched.page;
  await connected(page);
  while ((await page.getByTestId("dock-tab").count()) > 0) {
    const before = await page.getByTestId("dock-tab").count();
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("dock-tab")).toHaveCount(before - 1, { timeout: UI_TIMEOUT_MS });
  }
  await rowOf(page, threadId).click();
  const panel = panelOf(page, threadId);
  await expect(lastReplyOf(panel, turns)).toBeInViewport({ timeout: OPEN_TIMEOUT_MS });
  return { page, panel, threadId };
}

type ScrollState = { top: number; height: number; client: number; fromBottom: number };

/** The log's scroll element (`StickToBottom.Content`'s outer div, the log's first child). */
function scrollState(panel: Locator): Promise<ScrollState> {
  return panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')?.firstElementChild;
    if (!(el instanceof HTMLElement)) throw new Error("no log scroll element");
    return {
      top: el.scrollTop,
      height: el.scrollHeight,
      client: el.clientHeight,
      fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop,
    };
  });
}

/** Reads `scrollTop` until it has not changed for `SETTLE_READS` reads in a row. */
async function settledTop(panel: Locator): Promise<number> {
  const deadline = Date.now() + UI_TIMEOUT_MS;
  let last = (await scrollState(panel)).top;
  let same = 0;
  while (same < SETTLE_READS) {
    if (Date.now() > deadline) throw new Error("scroll position never settled");
    await sleep(SETTLE_READ_MS);
    const top = (await scrollState(panel)).top;
    same = top === last ? same + 1 : 0;
    last = top;
  }
  return last;
}

/** Mounted replies, items and the bound the brief sets from the viewport's turn capacity. */
async function mounted(
  panel: Locator,
): Promise<{ replies: number; items: number; viewportTurns: number; bound: number }> {
  const m = await panel.evaluate((root) => {
    const log = root.querySelector('[role="log"]')?.firstElementChild as HTMLElement | null;
    const heights = [...root.querySelectorAll<HTMLElement>("[data-index]")].map(
      (el) => el.offsetHeight,
    );
    return {
      replies: root.querySelectorAll('[data-testid="message-assistant"]').length,
      items: heights.length,
      client: log?.clientHeight ?? 0,
      minHeight: heights.length === 0 ? 0 : Math.min(...heights),
    };
  });
  const viewportTurns = m.minHeight === 0 ? 0 : Math.ceil(m.client / m.minHeight);
  const bound = Math.min(MAX_MOUNTED_REPLIES, MOUNTED_FACTOR * (TURN_OVERSCAN + viewportTurns + 1));
  return { replies: m.replies, items: m.items, viewportTurns, bound };
}

const domNodes = (page: Page): Promise<number> =>
  page.evaluate(() => document.getElementsByTagName("*").length);

/** `ConversationScrollButton`: the log's only direct button, shown while not at the bottom. */
const scrollButton = (panel: Locator): Locator => panel.locator('[role="log"] > button');

async function wheelOverLog(page: Page, panel: Locator): Promise<void> {
  const box = (await panel.locator('[role="log"]').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
}

// ---- tests ----

test("long-thread-virtualizes", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const turns = LONG_THREAD_SEED.turns;
  const { page, panel } = await openSeeded(turns);
  const lastReply = lastReplyOf(panel, turns);

  const atBottom = await mounted(panel);
  const nodesAtBottom = await domNodes(page);
  expect(atBottom.items).toBeGreaterThan(0);
  expect(atBottom.replies).toBeLessThanOrEqual(atBottom.bound);
  await expect(lastReply).toBeInViewport();
  await screenshot(page, "long-thread-virtualizes", "bottom");

  // To the very top with the wheel, as a reader would.
  await wheelOverLog(page, panel);
  let wheels = 0;
  while ((await scrollState(panel)).top !== 0 && wheels < MAX_WHEELS) {
    await page.mouse.wheel(0, WHEEL_DELTA_Y);
    wheels++;
    await sleep(WHEEL_GAP_MS);
  }
  await expect.poll(async () => (await scrollState(panel)).top, { timeout: UI_TIMEOUT_MS }).toBe(0);
  await expect(panel.getByText(turnText(1), { exact: true })).toBeInViewport();
  expect(await settledTop(panel)).toBe(0);
  const atTop = await mounted(panel);
  const nodesAtTop = await domNodes(page);
  expect(atTop.replies).toBeLessThanOrEqual(atTop.bound);
  await screenshot(page, "long-thread-virtualizes", "top");

  // Back to the end with the scroll button.
  await scrollButton(panel).click();
  await expect(lastReply).toBeInViewport({ timeout: OPEN_TIMEOUT_MS });
  await expect
    .poll(async () => (await scrollState(panel)).fromBottom, { timeout: OPEN_TIMEOUT_MS })
    .toBeLessThanOrEqual(BOTTOM_SLACK_PX);
  const backAtBottom = await mounted(panel);
  expect(backAtBottom.replies).toBeLessThanOrEqual(backAtBottom.bound);
  await screenshot(page, "long-thread-virtualizes", "back-at-bottom");

  evidence("long-thread-virtualizes", {
    test: "long-thread-virtualizes",
    seededTurns: turns,
    turnOverscan: TURN_OVERSCAN,
    maxMountedReplies: MAX_MOUNTED_REPLIES,
    atBottom: { ...atBottom, domNodes: nodesAtBottom },
    atTop: { ...atTop, domNodes: nodesAtTop, wheels },
    backAtBottom: { ...backAtBottom, domNodes: await domNodes(page) },
  });
});

test("scrolled-up-stays-put-while-streaming", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const { page, panel } = await openSeeded(LONG_THREAD_SEED.turns);

  await sendIn(panel, `${STREAM_FIXTURE} u`);
  // The send click moved the pointer onto the composer: the wheel goes over the log.
  await wheelOverLog(page, panel);
  for (let moved = 0; moved < SCROLL_UP_PX; moved += SCROLL_UP_STEP_PX)
    await page.mouse.wheel(0, -SCROLL_UP_STEP_PX);
  const settled = await settledTop(panel);
  const runningAtSampleStart = (await panel.getByTestId("turn-running").count()) > 0;
  await screenshot(page, "scrolled-up-stays-put-while-streaming", "scrolled-up");

  // Sampled in the page on its own clock, so the cadence is not Playwright's.
  const samples = await panel.evaluate(
    (root, { every, window }) =>
      new Promise<number[]>((resolve) => {
        const el = root.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
        const out = [el.scrollTop];
        const start = performance.now();
        const id = setInterval(() => {
          out.push(el.scrollTop);
          if (performance.now() - start >= window) {
            clearInterval(id);
            resolve(out);
          }
        }, every);
      }),
    { every: SAMPLE_EVERY_MS, window: SAMPLE_WINDOW_MS },
  );
  let totalMovePx = 0;
  for (let i = 1; i < samples.length; i++) totalMovePx += Math.abs(samples[i]! - samples[i - 1]!);
  expect(samples[0]).toBe(settled);
  expect(totalMovePx).toBeLessThanOrEqual(STAY_PUT_MAX_PX);
  const afterSampling = await scrollState(panel);
  expect(afterSampling.fromBottom).toBeGreaterThan(SCROLL_UP_PX / 2);
  await screenshot(page, "scrolled-up-stays-put-while-streaming", "stayed-put");

  // Re-stick while a reply streams. `stream-long` is over by now, so a second, longer reply
  // (`LONG_FIXTURE`, about 15 s) is sent, the reader escapes again, and the scroll button is
  // clicked while it still runs: the view must stick to the bottom and follow it to its end.
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, {
    timeout: STREAM_DONE_TIMEOUT_MS,
  });
  await sendIn(panel, `${LONG_FIXTURE} v`);
  await expect(panel.getByTestId("turn-running")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await wheelOverLog(page, panel);
  for (let moved = 0; moved < SCROLL_UP_PX; moved += SCROLL_UP_STEP_PX)
    await page.mouse.wheel(0, -SCROLL_UP_STEP_PX);
  await expect(scrollButton(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const escapedBeforeClick = await scrollState(panel);
  expect(escapedBeforeClick.fromBottom).toBeGreaterThan(SCROLL_UP_PX / 2);
  const runningAtClick = (await panel.getByTestId("turn-running").count()) > 0;
  expect(runningAtClick).toBe(true);
  await scrollButton(panel).click();
  // Stuck again: the button (shown only while the bottom lock is off) is gone at once.
  await expect(scrollButton(panel)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  // The spring has caught up from the escaped position: the bottom is within one view.
  await expect
    .poll(
      async () => {
        const state = await scrollState(panel);
        return state.fromBottom < state.client;
      },
      { timeout: UI_TIMEOUT_MS },
    )
    .toBe(true);
  const stuckWhileRunning = (await panel.getByTestId("turn-running").count()) > 0;
  expect(stuckWhileRunning).toBe(true);
  await screenshot(page, "scrolled-up-stays-put-while-streaming", "re-stuck-while-running");
  // Until the turn ends, every sample: the bottom lock holds (no scroll button), the reply is in
  // the log's view, and its growing bottom edge is less than one view below the view's bottom.
  // The follow is a smooth spring, so a block that lands at once (a table, a fence) is trailed
  // for a few frames; the largest trail is recorded.
  const follow = await panel.evaluate(
    (root, every) =>
      new Promise<{
        samples: number;
        edgeOutOfView: number;
        maxTrailPx: number;
        misses: number[][];
      }>((resolve) => {
        const el = root.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
        let samples = 0;
        let edgeOutOfView = 0;
        let maxTrailPx = 0;
        const misses: number[][] = [];
        const id = setInterval(() => {
          samples++;
          const replies = root.querySelectorAll('[data-testid="message-assistant"]');
          const r = replies[replies.length - 1]?.getBoundingClientRect();
          const view = el.getBoundingClientRect();
          if (r === undefined) edgeOutOfView++;
          else {
            const trail = r.bottom - view.bottom;
            maxTrailPx = Math.max(maxTrailPx, trail);
            const unlocked = root.querySelector('[role="log"] > button') !== null;
            if (unlocked || r.bottom <= view.top || trail >= view.height) {
              edgeOutOfView++;
              misses.push([samples, unlocked ? 1 : 0, Math.round(trail)]);
            }
          }
          if (root.querySelector('[data-testid="turn-running"]') === null) {
            clearInterval(id);
            resolve({ samples, edgeOutOfView, maxTrailPx, misses });
          }
        }, every);
      }),
    FOLLOW_SAMPLE_MS,
  );
  expect(follow.samples).toBeGreaterThan(1);
  expect(follow.edgeOutOfView).toBe(0);
  const reply = panel.getByTestId("message-assistant").last();
  await expect(reply.locator("h2")).toHaveCount(LONG_H2);
  await expect
    .poll(async () => (await scrollState(panel)).fromBottom, { timeout: UI_TIMEOUT_MS })
    .toBeLessThanOrEqual(BOTTOM_SLACK_PX);
  await expect(reply).toBeInViewport();
  await screenshot(page, "scrolled-up-stays-put-while-streaming", "stuck-to-bottom");

  evidence("scrolled-up-stays-put-while-streaming", {
    test: "scrolled-up-stays-put-while-streaming",
    scrollUpPx: SCROLL_UP_PX,
    settledTop: settled,
    runningAtSampleStart,
    sampleEveryMs: SAMPLE_EVERY_MS,
    sampleWindowMs: SAMPLE_WINDOW_MS,
    samples: samples.length,
    totalMovePx,
    budgetPx: STAY_PUT_MAX_PX,
    fromBottomAfterSampling: afterSampling.fromBottom,
    secondFixture: LONG_FIXTURE,
    fromBottomBeforeClick: escapedBeforeClick.fromBottom,
    runningAtClick,
    stuckWhileRunning,
    follow,
  });
});

test("short-thread-not-virtualized", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  expect(SHORT_THREAD_TURNS).toBeLessThan(VIRTUALIZE_MIN_TURNS);
  const { page, panel } = await openSeeded(SHORT_THREAD_TURNS);
  await expect(panel.getByTestId("message-assistant")).toHaveCount(SHORT_THREAD_TURNS);
  await expect(panel.getByTestId("message-user")).toHaveCount(SHORT_THREAD_TURNS);
  await expect(panel.locator("[data-virtual-turns] [data-index]")).toHaveCount(0);
  await expect(panel.locator("[data-virtual-turns]")).toHaveCount(0);
  await screenshot(page, "short-thread-not-virtualized", "opened");
  evidence("short-thread-not-virtualized", {
    test: "short-thread-not-virtualized",
    seededTurns: SHORT_THREAD_TURNS,
    replies: await panel.getByTestId("message-assistant").count(),
    virtualItems: await panel.locator("[data-virtual-turns] [data-index]").count(),
  });
});

/**
 * A thread whose view is past the hidden-tab budget lets go of it when hidden, and past the idle
 * cache too, so its entry is evicted. Shown again, the replay lands in a fresh entry: the list
 * must be subscribed to that one, not the evicted one, or the chat stays blank until reopened.
 */
/** 500 replies of 9,000 chars: about 9 MB as UTF-16, past `HIDDEN_VIEWS_MAX_BYTES` (8 MB). */
const OVER_BUDGET = { replyChars: 9_000, deltaChars: 3_000 } as const;
test("dropped-tab-replays-on-show", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const turns = LONG_THREAD_SEED.turns;
  const { page, panel, threadId } = await openSeeded(turns, OVER_BUDGET);
  await press(page, "Meta+KeyT");
  await expect(panelOf(page, threadId)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await tabOf(page, threadId).click();
  await expect(panel).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(lastReplyOf(panel, turns)).toBeInViewport({ timeout: OPEN_TIMEOUT_MS });
  expect((await mounted(panel)).items).toBeGreaterThan(0);
  await screenshot(page, "dropped-tab-replays-on-show", "back");
});

test("scroll-kept-across-tab-switch", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const { page, panel, threadId } = await openSeeded(LONG_THREAD_SEED.turns);
  await panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
  });
  const before = await settledTop(panel);
  const middle = await scrollState(panel);
  expect(middle.fromBottom).toBeGreaterThan(middle.client);
  expect(before).toBeGreaterThan(middle.client);
  await screenshot(page, "scroll-kept-across-tab-switch", "middle");

  await press(page, "Meta+KeyT");
  await expect(panelOf(page, threadId)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "scroll-kept-across-tab-switch", "other-tab");
  await tabOf(page, threadId).click();
  await expect(panel).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const after = await settledTop(panel);
  expect(Math.abs(after - before)).toBeLessThanOrEqual(KEPT_SCROLL_MAX_PX);
  await screenshot(page, "scroll-kept-across-tab-switch", "back");

  evidence("scroll-kept-across-tab-switch", {
    test: "scroll-kept-across-tab-switch",
    before,
    after,
    scrollHeight: middle.height,
    budgetPx: KEPT_SCROLL_MAX_PX,
  });
});
