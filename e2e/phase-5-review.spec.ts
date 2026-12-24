import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { panelOf, press, tabOf, waitForSavedLayout } from "./helpers/dock";
import type { Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import {
  installPerfProbes,
  LEAK_NODES_SLACK,
  readPerf,
  recordPerf,
  RENDERER_LONG_TASK_MAX_MS,
  rendererCounters,
  resetPerf,
  REVIEW_DOM_NODES_MAX,
  REVIEW_FIRST_PAINT_MAX_MS,
  SERVER_LOOP_MAX_MS,
  serverStats,
} from "./helpers/perf";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter, PERF_TAG } from "./helpers/report";
import { cspViolations, indexFacts, type IndexFacts, NO_CHANGES, reviewFiles, statText } from "./helpers/review";

/*
 * Task 6 fix round 1: the review pane on the real built app (hidden windows).
 *  - review-type-rename-mode-bidi: a file replaced by a symlink, a rename without content, a
 *    mode change and a name with a bidi override each get their own copy; nothing crashes and
 *    no patch text reaches the console.
 *  - review-visible-first-300: a 300-file diff paints its first diff within the budget, holds
 *    few DOM nodes, mounts only the files near the viewport, and scrolling up through files
 *    never seen moves the view by exactly the wheel distance.
 *  - review-hidden-tab-keeps-scroll: hiding the thread's tab and showing it again puts the
 *    review back where the reader left it, with only the near files mounted.
 *  - review-patch-cache-capped: scrolling file by file through about 4 MB of patches never holds
 *    more than the 2 MB budget, and a file evicted far up loads again when scrolled back to.
 *  - review-column-keeps-turn-list: opening the side column while a turn streams keeps the
 *    conversation pinned to the bottom; a reader scrolled up stays where they were.
 *  - turn-end-keeps-scroll: in a plain (unvirtualized) list with the column closed, a turn's end
 *    never jumps a reader who follows the bottom, and never moves one who scrolled up.
 *
 * Task 7 adds the `diff-*` suite below: the stat and the review against what plain git says, each
 * bucket (untracked, binary, filtered, renamed, ignored, nested, symlink, unmerged, huge, outside
 * the repo, over the file count), the owner's index and objects byte for byte, and the perf
 * budgets of `e2e/helpers/perf.ts`.
 */

const PHASE = "phase-5";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

const UI_TIMEOUT_MS = 10_000;
const STREAM_DONE_TIMEOUT_MS = 30_000;
const GIT_IDENTITY = ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid"];
/** Files in the large diff, and lines changed in each. */
const MANY_FILES = 300;
/** The client's patch budget (`CLIENT_PATCH_MAX_BYTES`, the server's total cap). */
const CLIENT_PATCH_MAX_BYTES = 2_097_152;
/** Files of about 200 KB of patch each: together about twice the budget. */
const BIG_FILES = 20;
const BIG_FILE_LINES = 1000;
const BIG_LINE_PAD = 90;
const LINES_PER_FILE = 40;
/** Diffs mounted at once may not exceed this (near the viewport only). */
const MAX_MOUNTED = 16;
const WHEEL_STEP_PX = 300;
const WHEEL_STEPS = 6;
/** A wheel step may move the view by the step plus or minus this. */
const WHEEL_SLACK_PX = 2;
const SETTLE_MS = 400;
const KEPT_SCROLL_MAX_PX = 4;
const BOTTOM_SLACK_PX = 4;
const FOLLOW_SAMPLE_MS = 100;
const MIN_FOLLOW_SAMPLES = 3;
const SCROLL_UP_PX = 600;
/** After a turn ends, the follow reaches the bottom within this. */
const TURN_END_SETTLE_MS = 1_000;
/**
 * No frame after a turn's end may sit further from the bottom than this: the follow's own lag
 * while streaming (40–130 px), never a jump (532 px before the fix).
 */
const TURN_END_MAX_FROM_BOTTOM_PX = 160;
/** A reader scrolled up may be moved by at most this when the turn ends. */
const READER_MOVE_MAX_PX = 2;
/** Something unique in a file's content: it must never reach the console. */
const SECRET = "PATCH_TEXT_MARKER_6f1d";
/** U+202E RIGHT-TO-LEFT OVERRIDE inside a file name. */
const BIDI_NAME = "invoice\u202Etxt.exe";
/** U+200B ZERO WIDTH SPACE inside a file name. */
const ZERO_WIDTH_NAME = "zero\u200Bwidth.ts";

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
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

// ---- helpers ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The owner's global git config (an LFS filter whose binary may be absent) never applies here. */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (repo: string, ...args: string[]) =>
  execFileSync("git", [...GIT_IDENTITY, ...args], { cwd: repo, env: GIT_ENV });

function repo(): string {
  const r = makeGitRepo();
  tempDirs.push(dirname(r));
  return r;
}

/** Launches, adds `repoPath`, runs one echo turn; returns the thread's panel. */
async function openThread(repoPath: string): Promise<{ launched: Launched; page: Page; panel: Locator; threadId: string }> {
  const launched = await launchChat();
  apps.push(launched);
  await addProject(launched, repoPath);
  const page = launched.page;
  await send(page, "echo hi");
  const panel = page.getByTestId("chat-panel").first();
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  const threadId = (await panel.getAttribute("data-thread-id"))!;
  await expect(panel.getByTestId("message-assistant")).toContainText("You said", { timeout: UI_TIMEOUT_MS });
  return { launched, page, panel: panelOf(page, threadId), threadId };
}

const stat = (panel: Locator) => panel.getByTestId("chat-diff-stat");
const firstPaintedLine = (panel: Locator) =>
  panel.locator('[data-testid="review-file-body"] [data-line]').first();

async function openReview(panel: Locator): Promise<number> {
  await expect(stat(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const t0 = Date.now();
  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toHaveAttribute("data-state", "ok", { timeout: UI_TIMEOUT_MS });
  return t0;
}

async function domNodes(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.collectGarbage");
    const counters = (await cdp.send("Memory.getDOMCounters")) as { nodes: number };
    return counters.nodes;
  } finally {
    await cdp.detach();
  }
}

/**
 * Starts a probe in the page: the stat's next pointerdown starts a clock, and a frame loop stops
 * it at the first frame whose review holds a rendered diff line (inside pierre's shadow root).
 */
function armFirstPaintProbe(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as { __firstPaint?: number | null; __listed?: number | null };
    w.__firstPaint = null;
    w.__listed = null;
    const onDown = (e: Event) => {
      const t = e.target as Element | null;
      if (t?.closest('[data-testid="chat-diff-stat"]') === null) return;
      document.removeEventListener("pointerdown", onDown, true);
      const start = performance.now();
      const tick = () => {
        if (w.__listed === null && document.querySelector('[data-testid="review-file"]') !== null) {
          w.__listed = performance.now() - start;
        }
        const hosts = document.querySelectorAll('[data-testid="review-file-body"] diffs-container');
        for (const h of hosts) {
          if (h.shadowRoot?.querySelector("[data-line]")) {
            w.__firstPaint = performance.now() - start;
            return;
          }
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    document.addEventListener("pointerdown", onDown, true);
  });
}

async function readFirstPaintProbe(page: Page): Promise<number> {
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __firstPaint?: number | null }).__firstPaint ?? null), {
      timeout: UI_TIMEOUT_MS,
    })
    .not.toBeNull();
  return Math.round(
    await page.evaluate(() => (window as unknown as { __firstPaint: number }).__firstPaint),
  );
}

const mountedCount = (panel: Locator) =>
  panel.locator('[data-testid="review-file-body"][data-mounted="true"]').count();

/** `review-scroll`'s position, and the first row whose top is inside the view. */
function reviewScroll(panel: Locator): Promise<{ top: number; height: number; client: number; row: string | null; rowTop: number }> {
  return panel.getByTestId("review-scroll").evaluate((el) => {
    const box = el.getBoundingClientRect();
    // The row at the top of the view: the last one whose top is above the view's bottom
    // and whose bottom is below its top (a tall file's row can start above the view).
    let row: string | null = null;
    let rowTop = 0;
    for (const r of el.querySelectorAll<HTMLElement>('[data-testid="review-file"]')) {
      const b = r.getBoundingClientRect();
      const t = b.top - box.top;
      if (b.bottom - box.top > 0 && t < el.clientHeight) {
        row = r.dataset.path ?? null;
        rowTop = t;
        break;
      }
    }
    return { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight, row, rowTop };
  });
}

/** Where a given row's top is, relative to the scroll box (null when not rendered). */
function rowTopOf(panel: Locator, path: string): Promise<number | null> {
  return panel.getByTestId("review-scroll").evaluate((el, p) => {
    const row = [...el.querySelectorAll<HTMLElement>('[data-testid="review-file"]')].find((r) => r.dataset.path === p);
    return row === undefined ? null : row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  }, path);
}

/** The conversation log's scroll element state (`StickToBottom`'s scroller). */
function logScroll(panel: Locator): Promise<{ top: number; fromBottom: number; client: number }> {
  return panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')?.firstElementChild;
    if (!(el instanceof HTMLElement)) throw new Error("no log scroll element");
    return { top: el.scrollTop, fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop, client: el.clientHeight };
  });
}

type ScrollFrame = { t: number; top: number; fromBottom: number; state: string };

/** Records the log's scroll state and the last turn's state at every frame, from now on. */
function recordScrollFrames(panel: Locator): Promise<void> {
  return panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')?.firstElementChild;
    if (!(el instanceof HTMLElement)) throw new Error("no log scroll element");
    const w = window as unknown as { __scrollFrames?: unknown[]; __scrollFramesStop?: boolean };
    const frames: unknown[] = [];
    w.__scrollFrames = frames;
    w.__scrollFramesStop = false;
    const t0 = performance.now();
    const tick = () => {
      const last = [...root.querySelectorAll<HTMLElement>("[data-turn-state]")].at(-1);
      frames.push({
        t: Math.round(performance.now() - t0),
        top: el.scrollTop,
        fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop,
        state: last?.dataset.turnState ?? "",
      });
      if (!w.__scrollFramesStop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function stopScrollFrames(page: Page): Promise<ScrollFrame[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __scrollFrames?: ScrollFrame[]; __scrollFramesStop?: boolean };
    w.__scrollFramesStop = true;
    return w.__scrollFrames ?? [];
  });
}

/** The frames from the first one whose last turn is no longer running. */
function framesAfterTurnEnd(frames: ScrollFrame[]): ScrollFrame[] {
  const end = frames.findIndex((f) => f.state !== "running");
  expect(end).toBeGreaterThan(0);
  return frames.slice(end);
}

/** A repo with `MANY_FILES` committed files, each with every line changed in the working tree. */
function manyFilesRepo(): string {
  const r = repo();
  const body = (v: string) =>
    Array.from({ length: LINES_PER_FILE }, (_, i) => `export const v${i} = "${v}${i}";`).join("\n") + "\n";
  const name = (i: number) => `f${String(i).padStart(3, "0")}.ts`;
  for (let i = 0; i < MANY_FILES; i++) writeFileSync(join(r, name(i)), body("a"));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "many");
  for (let i = 0; i < MANY_FILES; i++) writeFileSync(join(r, name(i)), body("b"));
  return r;
}

// ---- tests ----

test("review-type-rename-mode-bidi", async () => {
  const r = repo();
  writeFileSync(join(r, "becomes-link.txt"), `${SECRET} file content\n`);
  writeFileSync(join(r, "moved-from.md"), "# kept\n\nthe same text\n");
  writeFileSync(join(r, "run.sh"), "#!/bin/sh\necho run\n");
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "fixtures");
  const { page, panel } = await openThread(r);
  const consoleText: string[] = [];
  page.on("console", (m) => consoleText.push(m.text()));

  rmSync(join(r, "becomes-link.txt"));
  symlinkSync("src/app.ts", join(r, "becomes-link.txt"));
  git(r, "mv", "moved-from.md", "moved-to.md");
  chmodSync(join(r, "run.sh"), 0o755);
  writeFileSync(join(r, BIDI_NAME), `${SECRET} bidi\n`);
  writeFileSync(join(r, ZERO_WIDTH_NAME), "export const z = 1;\n");
  await panel.getByTestId("composer-input").fill("echo changed");
  await panel.getByTestId("composer-send").click();
  await expect(stat(panel)).not.toHaveText("+0 −0", { timeout: UI_TIMEOUT_MS });
  await openReview(panel);
  const row = (path: string) => panel.locator(`[data-testid="review-file"][data-path="${path}"]`);

  await expect(row("becomes-link.txt")).toHaveAttribute("data-status", "type-changed");
  await expect(row("becomes-link.txt").getByTestId("review-type-changed")).toHaveText("Changed from file to symlink", {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(row("moved-to.md")).toHaveAttribute("data-status", "renamed");
  await expect(row("moved-to.md").getByTestId("review-header-only")).toHaveText("Renamed without content changes", {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(row("run.sh").getByTestId("review-header-only")).toHaveText("File mode changed 100644 → 100755", {
    timeout: UI_TIMEOUT_MS,
  });
  // The bidi override is shown as an escape, never applied.
  const bidiName = row(BIDI_NAME).getByTestId("review-file-name");
  await expect(bidiName).toHaveText("invoice\\u{202E}txt.exe");
  await expect(row(ZERO_WIDTH_NAME).getByTestId("review-file-name")).toHaveText("zero\\u{200B}width.ts");
  await expect(panel.getByTestId("review-unrenderable")).toHaveCount(0);
  await expect(page.getByTestId("app-error")).toHaveCount(0);
  await expect(page.getByTestId("review-error")).toHaveCount(0);
  await screenshot(page, "review-type-rename-mode-bidi", "split");

  await panel.getByTestId("review-style").getByRole("button", { name: "unified" }).click();
  await expect(panel.getByTestId("review-style")).toHaveAttribute("data-style", "unified");
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "review-type-rename-mode-bidi", "unified");

  const leaked = consoleText.filter((t) => t.includes(SECRET)).length;
  expect(leaked).toBe(0);
  evidence("review-type-rename-mode-bidi", {
    rows: await panel.getByTestId("review-file").evaluateAll((els) =>
      els.map((e) => ({ status: e.getAttribute("data-status"), kind: e.getAttribute("data-kind") })),
    ),
    consoleLines: consoleText.length,
    consoleLinesWithPatchText: leaked,
  });
});

test("review-visible-first-300", { tag: PERF_TAG }, async () => {
  const r = manyFilesRepo();
  const { page, panel } = await openThread(r);
  const before = await domNodes(page);
  // Measured in the page: from the stat's pointerdown to the first frame that holds a diff line.
  await armFirstPaintProbe(page);
  await openReview(panel);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const firstPaintMs = await readFirstPaintProbe(page);
  await sleep(SETTLE_MS * 2);
  const paneNodes = (await domNodes(page)) - before;
  const files = await panel.getByTestId("review-file").count();
  const mounted = await mountedCount(panel);
  await screenshot(page, "review-visible-first-300", "opened");
  expect(files).toBe(MANY_FILES);
  expect(firstPaintMs).toBeLessThanOrEqual(REVIEW_FIRST_PAINT_MAX_MS);
  expect(paneNodes).toBeLessThanOrEqual(REVIEW_DOM_NODES_MAX);
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThanOrEqual(MAX_MOUNTED);

  // Jump near the end (the files in between were never mounted), then wheel up through them.
  const scroller = panel.getByTestId("review-scroll");
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight * 0.75));
  await sleep(SETTLE_MS * 2);
  const box = (await scroller.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const steps: { row: string; moved: number }[] = [];
  for (let i = 0; i < WHEEL_STEPS; i++) {
    const s = await reviewScroll(panel);
    if (s.row === null) throw new Error("no row in view");
    await page.mouse.wheel(0, -WHEEL_STEP_PX);
    await sleep(SETTLE_MS);
    const after = await rowTopOf(panel, s.row);
    steps.push({ row: String(i), moved: after === null ? Number.NaN : after - s.rowTop });
  }
  await screenshot(page, "review-visible-first-300", "scrolled-up");
  const mountedAfter = await mountedCount(panel);
  evidence("review-visible-first-300", {
    firstPaintMs,
    budgetFirstPaintMs: REVIEW_FIRST_PAINT_MAX_MS,
    paneNodes,
    budgetNodes: REVIEW_DOM_NODES_MAX,
    files,
    mounted,
    mountedAfterScroll: mountedAfter,
    wheelStepPx: WHEEL_STEP_PX,
    movedPerStep: steps.map((s) => s.moved),
  });
  for (const s of steps) expect(Math.abs(s.moved - WHEEL_STEP_PX)).toBeLessThanOrEqual(WHEEL_SLACK_PX);
  expect(mountedAfter).toBeLessThanOrEqual(MAX_MOUNTED);
});

test("review-hidden-tab-keeps-scroll", async () => {
  const r = manyFilesRepo();
  const { page, panel, threadId } = await openThread(r);
  await openReview(panel);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const scroller = panel.getByTestId("review-scroll");
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight * 0.4));
  await sleep(SETTLE_MS * 2);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const kept = await reviewScroll(panel);
  await screenshot(page, "review-hidden-tab-keeps-scroll", "middle");

  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(panel).toBeHidden();
  await sleep(SETTLE_MS);
  await screenshot(page, "review-hidden-tab-keeps-scroll", "other-tab");

  await tabOf(page, threadId).click();
  await expect(panel.getByTestId("review-pane")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await sleep(SETTLE_MS * 2);
  const back = await reviewScroll(panel);
  const mounted = await mountedCount(panel);
  await screenshot(page, "review-hidden-tab-keeps-scroll", "back");
  evidence("review-hidden-tab-keeps-scroll", {
    keptTop: kept.top,
    backTop: back.top,
    keptRow: kept.row,
    backRow: back.row,
    mounted,
  });
  expect(Math.abs(back.top - kept.top)).toBeLessThanOrEqual(KEPT_SCROLL_MAX_PX);
  expect(back.row).toBe(kept.row);
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThanOrEqual(MAX_MOUNTED);
});

// `@perf`: it samples the log's scroll every FOLLOW_SAMPLE_MS while a turn streams and needs more
// than MIN_FOLLOW_SAMPLES of them; in a loaded parallel lane each sample is slow and the stream ends
// first (seen: 3). It runs in the serial perf lane, like the other timing tests.
test("review-column-keeps-turn-list", { tag: PERF_TAG }, async () => {
  const r = repo();
  // The Changes button comes with the first change.
  writeFileSync(join(r, "by-hand.txt"), "one\n");
  const { page, panel } = await openThread(r);
  const input = panel.getByTestId("composer-input");
  for (const text of ["stream-long one", "stream-long two"]) {
    await input.fill(text);
    await panel.getByTestId("composer-send").click();
    await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
    await expect(panel.getByTestId("message-assistant")).toHaveCount(text.endsWith("one") ? 2 : 3, {
      timeout: STREAM_DONE_TIMEOUT_MS,
    });
  }

  // 1. Opening the column mid-stream keeps the conversation pinned to the bottom.
  await input.fill("stream-long three");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("message-assistant")).toHaveCount(4, { timeout: UI_TIMEOUT_MS });
  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "review-column-keeps-turn-list", "opened-mid-stream");
  // Followed while it streams: the growing edge stays in view at every sample.
  const follow: number[] = [];
  let client = 0;
  while ((await panel.getByTestId("composer-stop").count()) > 0) {
    const s = await logScroll(panel);
    client = s.client;
    follow.push(Math.round(s.fromBottom));
    await sleep(FOLLOW_SAMPLE_MS);
  }
  await screenshot(page, "review-column-keeps-turn-list", "stream-done");
  expect(follow.length).toBeGreaterThan(MIN_FOLLOW_SAMPLES);
  for (const fromBottom of follow) expect(fromBottom).toBeLessThan(client);
  // The turn's end leaves the view at the bottom (it used to land 1132 px up with the column open).
  await expect
    .poll(async () => (await logScroll(panel)).fromBottom, { timeout: TURN_END_SETTLE_MS })
    .toBeLessThanOrEqual(BOTTOM_SLACK_PX);
  const pinned = await logScroll(panel);

  // 2. A reader scrolled up is not moved to the bottom by opening the column.
  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toHaveCount(0);
  await sleep(SETTLE_MS);
  const log = panel.locator('[role="log"]');
  const lb = (await log.boundingBox())!;
  await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2);
  await page.mouse.wheel(0, -SCROLL_UP_PX);
  await sleep(SETTLE_MS * 2);
  const up = await logScroll(panel);
  expect(up.fromBottom).toBeGreaterThan(SCROLL_UP_PX / 2);
  // The message the reader is looking at.
  const anchorIndex = await panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')!.firstElementChild!.getBoundingClientRect();
    const msgs = [...root.querySelectorAll('[data-testid="message-assistant"], [data-testid="message-user"]')];
    return msgs.findIndex((m) => {
      const b = m.getBoundingClientRect();
      return b.bottom > el.top + 20 && b.top < el.bottom - 20;
    });
  });
  expect(anchorIndex).toBeGreaterThanOrEqual(0);
  await screenshot(page, "review-column-keeps-turn-list", "scrolled-up");
  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await sleep(SETTLE_MS * 2);
  const after = await logScroll(panel);
  const anchorStillVisible = await panel.evaluate((root, i) => {
    const el = root.querySelector('[role="log"]')!.firstElementChild!.getBoundingClientRect();
    const m = [...root.querySelectorAll('[data-testid="message-assistant"], [data-testid="message-user"]')][i];
    if (m === undefined) return false;
    const b = m.getBoundingClientRect();
    return b.bottom > el.top && b.top < el.bottom;
  }, anchorIndex);
  await screenshot(page, "review-column-keeps-turn-list", "column-opened-scrolled-up");
  evidence("review-column-keeps-turn-list", {
    followFromBottom: follow,
    followClientHeight: client,
    turnEndFromBottom: pinned.fromBottom,
    scrolledUpFromBottom: up.fromBottom,
    afterOpenFromBottom: after.fromBottom,
    anchorStillVisible,
  });
  expect(after.fromBottom).toBeGreaterThan(BOTTOM_SLACK_PX);
  expect(anchorStillVisible).toBe(true);
});

test("turn-end-keeps-scroll", async () => {
  const r = repo();
  const { page, panel } = await openThread(r);
  const input = panel.getByTestId("composer-input");

  // 1. Following the bottom (plain list, review column closed): the turn's end never jumps.
  await input.fill("stream-long one");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("composer-stop")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(panel.locator("[data-virtual-turns]")).toHaveCount(0);
  await expect(panel.getByTestId("review-pane")).toHaveCount(0);
  await recordScrollFrames(panel);
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
  await expect
    .poll(async () => (await logScroll(panel)).fromBottom, { timeout: TURN_END_SETTLE_MS })
    .toBeLessThanOrEqual(BOTTOM_SLACK_PX);
  const pinnedFrames = framesAfterTurnEnd(await stopScrollFrames(page));
  const pinnedWorst = Math.max(...pinnedFrames.map((f) => f.fromBottom));
  await screenshot(page, "turn-end-keeps-scroll", "pinned-after-end");

  // 2. A reader scrolled up mid-stream is not moved when the turn ends.
  await input.fill("stream-long two");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("composer-stop")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(panel.getByTestId("message-assistant")).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  const log = panel.locator('[role="log"]');
  const lb = (await log.boundingBox())!;
  await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2);
  await page.mouse.wheel(0, -SCROLL_UP_PX);
  await sleep(SETTLE_MS);
  // Still streaming, or the case is not the one under test.
  await expect(panel.getByTestId("composer-stop")).toHaveCount(1);
  await recordScrollFrames(panel);
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
  await sleep(TURN_END_SETTLE_MS);
  const readerFrames = await stopScrollFrames(page);
  const readerTop = readerFrames[0]!.top;
  const readerAfterEnd = framesAfterTurnEnd(readerFrames);
  const readerWorstMove = Math.max(...readerAfterEnd.map((f) => Math.abs(f.top - readerTop)));
  const readerEnd = await logScroll(panel);
  await screenshot(page, "turn-end-keeps-scroll", "reader-after-end");

  evidence("turn-end-keeps-scroll", {
    pinnedFramesAfterEnd: pinnedFrames.length,
    pinnedWorstFromBottom: Math.round(pinnedWorst),
    readerTopBeforeEnd: Math.round(readerTop),
    readerFramesAfterEnd: readerAfterEnd.length,
    readerWorstMove: Math.round(readerWorstMove),
    readerEndFromBottom: Math.round(readerEnd.fromBottom),
  });
  expect(pinnedWorst).toBeLessThan(TURN_END_MAX_FROM_BOTTOM_PX);
  expect(readerEnd.fromBottom).toBeGreaterThan(SCROLL_UP_PX / 2);
  expect(readerWorstMove).toBeLessThanOrEqual(READER_MOVE_MAX_PX);
});

test("review-patch-cache-capped", async () => {
  // A launch, a review of ~4 MB of patches, then 20 file-by-file loads plus one more (each bounded
  // by UI_TIMEOUT_MS): more than the 30 s default in a loaded parallel lane (seen timing out). What
  // it checks is bytes held, not speed.
  test.setTimeout(120_000);
  const r = repo();
  const pad = "x".repeat(BIG_LINE_PAD);
  const body = (v: string) =>
    Array.from({ length: BIG_FILE_LINES }, (_, i) => `export const v${i} = "${v}${i}${pad}";`).join("\n") + "\n";
  const name = (i: number) => `big${String(i).padStart(2, "0")}.ts`;
  for (let i = 0; i < BIG_FILES; i++) writeFileSync(join(r, name(i)), body("a"));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "big");
  for (let i = 0; i < BIG_FILES; i++) writeFileSync(join(r, name(i)), body("b"));
  const { page, panel } = await openThread(r);
  await openReview(panel);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  // Every file expanded (the default expands only the first ~200 KB).
  await panel.locator('[data-testid="review-file"][data-expanded="false"] > button').evaluateAll((bs) =>
    bs.forEach((b) => (b as HTMLButtonElement).click()),
  );
  const pane = panel.getByTestId("review-pane");
  const row = (i: number) => panel.locator(`[data-testid="review-file"][data-path="${name(i)}"]`);
  const held: number[] = [];
  for (let i = 0; i < BIG_FILES; i++) {
    await row(i).evaluate((el) => el.scrollIntoView({ block: "start" }));
    await expect(row(i).locator('[data-testid="review-file-body"][data-mounted="true"] [data-line]').first()).toBeAttached({
      timeout: UI_TIMEOUT_MS,
    });
    held.push(Number(await pane.getAttribute("data-patch-bytes")));
  }
  await screenshot(page, "review-patch-cache-capped", "at-end");
  const peak = Number(await pane.getAttribute("data-patch-bytes-peak"));
  // Back to the first file: evicted long ago, loaded again.
  await row(0).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect(row(0).locator('[data-testid="review-file-body"][data-mounted="true"] [data-line]').first()).toBeAttached({
    timeout: UI_TIMEOUT_MS,
  });
  await screenshot(page, "review-patch-cache-capped", "back-at-top");
  evidence("review-patch-cache-capped", { files: BIG_FILES, heldPerStep: held, peak, budget: CLIENT_PATCH_MAX_BYTES });
  expect(Math.max(...held)).toBeGreaterThan(CLIENT_PATCH_MAX_BYTES / 2);
  expect(peak).toBeLessThanOrEqual(CLIENT_PATCH_MAX_BYTES);
  await expect(panel.getByTestId("review-file-failed")).toHaveCount(0);
  await expect(panel.getByTestId("review-stale")).toHaveCount(0);
});

// ---- Task 7: the diff suite ----

const TURN_DONE_TIMEOUT_MS = 30_000;
const SAVE_WITHIN_MS = 2_000;
const CROSS_THREAD_WITHIN_MS = 2_000;
const UNCHANGED_FOR_MS = 1_500;
const UNCHANGED_SAMPLE_MS = 250;
/** Past DIFF_REFRESH_COALESCE_MS (300) and a trailing single-flight run. */
const TURN_REFRESH_QUIET_MS = 1_000;
/** `DIFF_FOCUS_REFRESH_MS` (contracts): focus refreshes at most this often. */
const DIFF_FOCUS_REFRESH_MS = 2_000;
/** `DIFF_TOTAL_MAX_BYTES` (contracts). */
const DIFF_TOTAL_MAX_BYTES = 2_097_152;
/** `DIFF_MAX_FILES` (contracts). */
const DIFF_MAX_FILES = 1_000;
const RESPOND_WITHIN_MS = 1_000;
const OVER_MAX_FILES = 5;
const OUTSIDE_FILE = "outside-5e2a.txt";
const BIG_TXT_LINES = 20_000;
const HUGE_LINE = "x".repeat(1024);
const HUGE_LINES = 9216;
const REFRESH_CLICKS = 3;

/** Sends `text` in the panel's composer and waits for the turn to end. */
async function turn(panel: Locator, text: string, done: RegExp | string = "Done."): Promise<void> {
  await panel.getByTestId("composer-input").fill(text);
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("message-assistant").last()).toContainText(done, { timeout: TURN_DONE_TIMEOUT_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: TURN_DONE_TIMEOUT_MS });
}

const row = (panel: Locator, path: string) => panel.locator(`[data-testid="review-file"][data-path="${path}"]`);

/** Expands a collapsed file row. */
async function expand(panel: Locator, path: string): Promise<void> {
  const r = row(panel, path);
  if ((await r.getAttribute("data-expanded")) === "false") await r.locator(":scope > button").click();
  await expect(r).toHaveAttribute("data-expanded", "true");
}

/** The text pierre drew for a row (inside its diff's shadow roots). */
const drawnText = (r: Locator): Promise<string> =>
  r.evaluate((el) =>
    [...el.querySelectorAll("diffs-container")].map((h) => h.shadowRoot?.textContent ?? "").join("\n"),
  );

/** `+A −D` from plain git on a copy of the repo: `git add -A`, then `--numstat` against HEAD. */
function independentStat(repoPath: string): { additions: number; deletions: number; files: number; uncounted: number } {
  const copy = join(mkdtempSync(join(tmpdir(), "aftermath-numstat-")), "copy");
  tempDirs.push(dirname(copy));
  cpSync(repoPath, copy, { recursive: true, verbatimSymlinks: true });
  git(copy, "add", "-A");
  const out = execFileSync("git", ["diff", "--cached", "-M", "--numstat", "HEAD"], { cwd: copy, env: GIT_ENV }).toString();
  let additions = 0;
  let deletions = 0;
  let files = 0;
  let uncounted = 0;
  for (const line of out.trim().split("\n").filter(Boolean)) {
    const [a, d] = line.split("\t");
    files += 1;
    if (a === "-") uncounted += 1;
    if (a !== "-") additions += Number(a);
    if (d !== "-") deletions += Number(d);
  }
  return { additions, deletions, files, uncounted };
}

/** The stat the app must show for `s`: `~` when some file (a binary) has no line counts. */
const expectedStat = (s: { additions: number; deletions: number; uncounted: number }): string =>
  `${s.uncounted > 0 ? "~" : ""}+${s.additions} −${s.deletions}`;

/** The owner's git state that must never change: everything but the work-tree status. */
const repoBytes = (f: IndexFacts) => ({
  indexMtimeMs: f.indexMtimeMs,
  indexSha: f.indexSha,
  hasLock: f.hasLock,
  objectCount: f.objectCount,
  objectsSha: f.objectsSha,
});

/** Every element of the review pane, shadow roots included. */
const paneNodeCount = (panel: Locator): Promise<number> =>
  panel.getByTestId("review-pane").evaluate((root) => {
    let n = 0;
    const walk = (r: Element | ShadowRoot): void => {
      for (const el of r.querySelectorAll("*")) {
        n += 1;
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return n;
  });

async function waitStat(panel: Locator, text: string, ms = UI_TIMEOUT_MS): Promise<void> {
  await expect.poll(() => statText(panel), { timeout: ms }).toBe(text);
}

test("diff-stat-after-turn", async () => {
  const r = repo();
  const { launched, page, panel, threadId } = await openThread(r);
  await waitStat(panel, NO_CHANGES);
  const statsSeen = [await statText(panel)];
  await turn(panel, "diff-edit");
  await waitStat(panel, "+1 −1");
  statsSeen.push(await statText(panel));
  await screenshot(page, "diff-stat-after-turn", "stat");

  await openReview(panel);
  const files = await reviewFiles(panel);
  expect(files.map((f) => ({ path: f.path, status: f.status }))).toEqual([{ path: "src/app.ts", status: "modified" }]);
  const short = git(r, "rev-parse", "--short=7", "HEAD").toString().trim();
  const base = await panel.getByTestId("review-base").textContent();
  expect(base).toBe(`Changes vs HEAD @${short}`);
  const style = panel.getByTestId("review-style");
  if ((await style.getAttribute("data-style")) !== "split") await style.getByRole("button", { name: "split" }).click();
  await expect(style).toHaveAttribute("data-style", "split");
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const highlighted = () =>
    row(panel, "src/app.ts").evaluate((el) =>
      [...el.querySelectorAll("diffs-container")].some((h) =>
        [...(h.shadowRoot?.querySelectorAll("span[style]") ?? [])].some((s) => /color/i.test(s.getAttribute("style") ?? "")),
      ),
    );
  await expect.poll(highlighted, { timeout: UI_TIMEOUT_MS }).toBe(true);
  await screenshot(page, "diff-stat-after-turn", "split");
  await style.getByRole("button", { name: "unified" }).click();
  await expect(style).toHaveAttribute("data-style", "unified");
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect.poll(highlighted, { timeout: UI_TIMEOUT_MS }).toBe(true);
  await screenshot(page, "diff-stat-after-turn", "unified");

  const saved = await waitForSavedLayout(
    launched.dataDir,
    (row) => JSON.stringify(row.body).includes(threadId) && JSON.stringify(row.body).includes('"reviewOpen":true'),
    SAVE_WITHIN_MS,
  );
  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toHaveCount(0);
  await screenshot(page, "diff-stat-after-turn", "closed");
  evidence("diff-stat-after-turn", {
    stats: statsSeen,
    base,
    files: files.map(({ path, status, kind }) => ({ path, status, kind })),
    highlighted: true,
    reviewOpenSaved: saved !== null,
  });
});

test("diff-mixed-changes", async () => {
  const r = repo();
  writeFileSync(join(r, "src/gone.ts"), "export const gone = true;\n");
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "gone");
  const preLaunch = indexFacts(r);
  const { page, panel } = await openThread(r);
  await turn(panel, "diff-mixed");
  const before = indexFacts(r);
  const expected = independentStat(r);
  await waitStat(panel, expectedStat(expected));
  await openReview(panel);
  await expect(panel.getByTestId("review-file")).toHaveCount(4, { timeout: UI_TIMEOUT_MS });
  const files = await reviewFiles(panel);
  const by = (p: string) => files.find((f) => f.path === p);
  expect(by("notes/a b.md")).toMatchObject({ status: "added", kind: "text" });
  expect(by("assets/pixel.png")).toMatchObject({ status: "added", kind: "binary" });
  expect(by("src/main.ts")).toMatchObject({ status: "renamed", name: "src/app.ts → src/main.ts" });
  expect(by("src/gone.ts")).toMatchObject({ status: "deleted" });
  await expand(panel, "assets/pixel.png");
  await expect(row(panel, "assets/pixel.png").getByTestId("review-binary")).toHaveText("Binary file");
  await expect(row(panel, "assets/pixel.png")).toContainText("content not diffed");
  await screenshot(page, "diff-mixed-changes", "review");
  await panel.getByTestId("review-refresh").click();
  await expect(panel.getByTestId("review-pane")).toHaveAttribute("data-loading", "false", { timeout: UI_TIMEOUT_MS });
  const after = indexFacts(r);
  const shown = await statText(panel);
  evidence("diff-mixed-changes", {
    entries: files.map(({ path, status, kind, name }) => ({ path, status, kind, name })),
    statShown: shown,
    independentNumstat: expected,
    indexUntouched: JSON.stringify(after) === JSON.stringify(before),
    indexAndObjectsSameAsBeforeLaunch: JSON.stringify(repoBytes(after)) === JSON.stringify(repoBytes(preLaunch)),
    objectCount: after.objectCount,
  });
  expect(after).toEqual(before);
  expect(repoBytes(after)).toEqual(repoBytes(preLaunch));
});

test("diff-dirty-tree-index-untouched", async () => {
  const r = repo();
  // Staged, then edited again on top (two layers in one file), plus an untracked file.
  writeFileSync(join(r, "src/app.ts"), "export const a = 1;\nexport const staged = 2;\n");
  git(r, "add", "src/app.ts");
  writeFileSync(join(r, "src/app.ts"), "export const a = 1;\nexport const staged = 2;\nexport const unstaged = 3;\n");
  writeFileSync(join(r, "untracked.md"), "one\ntwo\n");
  const before = indexFacts(r);
  const expected = independentStat(r);
  const { page, panel } = await openThread(r);
  await waitStat(panel, expectedStat(expected));
  await openReview(panel);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const files = await reviewFiles(panel);
  await panel.getByTestId("review-refresh").click();
  await expect(panel.getByTestId("review-pane")).toHaveAttribute("data-loading", "false", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "diff-dirty-tree-index-untouched", "review");
  const after = indexFacts(r);
  // The staged entry is still staged, byte for byte.
  const staged = git(r, "diff", "--cached", "--numstat").toString().trim();
  evidence("diff-dirty-tree-index-untouched", {
    entries: files.map(({ path, status, kind }) => ({ path, status, kind })),
    statShown: await statText(panel),
    independentNumstat: expected,
    stagedNumstat: staged,
    indexUntouched: JSON.stringify(after) === JSON.stringify(before),
  });
  expect(files.map((f) => `${f.path}:${f.status}`).sort()).toEqual(["src/app.ts:modified", "untracked.md:added"]);
  expect(staged).toBe("1\t0\tsrc/app.ts");
  expect(after).toEqual(before);
});

test("diff-outside-ignored-nested", async () => {
  const r = repo();
  writeFileSync(join(r, ".gitignore"), "*.log\n");
  git(r, "add", ".gitignore");
  git(r, "commit", "-q", "-m", "ignore logs");
  mkdirSync(join(r, "vendor/lib"), { recursive: true });
  git(join(r, "vendor/lib"), "init", "-q");
  writeFileSync(join(r, "vendor/lib/inner.ts"), "export const inner = 1;\n");
  symlinkSync("/etc/hosts", join(r, "link-out"));
  const before = indexFacts(r);
  const { page, panel } = await openThread(r);
  await panel.getByTestId("composer-input").fill("diff-outside");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("message-assistant").last()).toContainText("Done.", { timeout: TURN_DONE_TIMEOUT_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: TURN_DONE_TIMEOUT_MS });
  // `../outside-5e2a.txt` lands under the OS temp dir (every e2e repo does), which Auto writes unasked.
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
  const outsideExists = existsSync(join(dirname(r), OUTSIDE_FILE));
  expect(outsideExists).toBe(true);
  expect(existsSync(join(r, "debug.log"))).toBe(true);

  await openReview(panel);
  await expect(panel.getByTestId("review-file").first()).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const files = await reviewFiles(panel);
  const outsideShown = files.some((f) => f.path.includes("outside"));
  expect(outsideShown).toBe(false);
  expect(files.some((f) => f.path === "debug.log")).toBe(false);
  const nested = files.find((f) => f.path.replace(/\/$/, "") === "vendor/lib");
  expect(nested?.kind).toBe("nested-repo");
  expect(files.some((f) => f.path.startsWith("vendor/lib/"))).toBe(nested?.path === "vendor/lib/");
  const link = files.find((f) => f.path === "link-out");
  expect(link?.kind).toBe("symlink");
  await expand(panel, nested!.path);
  await expect(row(panel, nested!.path).getByTestId("review-nested-repo")).toHaveText("Nested repository");
  await expand(panel, "link-out");
  await expect.poll(() => drawnText(row(panel, "link-out")), { timeout: UI_TIMEOUT_MS }).toContain("/etc/hosts");
  const linkText = await drawnText(row(panel, "link-out"));
  // The target's text, never the file it points at.
  expect(linkText.includes("localhost")).toBe(false);
  await screenshot(page, "diff-outside-ignored-nested", "review");
  const after = indexFacts(r);
  evidence("diff-outside-ignored-nested", {
    kinds: files.map(({ path, status, kind }) => ({ path, status, kind })),
    outsideShown,
    outsideFileExists: outsideExists,
    ignoredShown: false,
    symlinkShowsTargetOnly: true,
    indexUntouched: JSON.stringify(repoBytes(after)) === JSON.stringify(repoBytes(before)),
  });
  expect(repoBytes(after)).toEqual(repoBytes(before));
});

test("diff-large-truncated", { tag: PERF_TAG }, async () => {
  const r = repo();
  const { page, panel, threadId } = await openThread(r);
  await turn(panel, "diff-large");
  await expect.poll(() => statText(panel), { timeout: UI_TIMEOUT_MS }).toMatch(/^~\+\d+ −0$/);
  const shown = await statText(panel);
  const t0 = Date.now();
  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const paneOpenMs = Date.now() - t0;
  await expect(panel.getByTestId("review-pane")).toHaveAttribute("data-state", "ok", { timeout: UI_TIMEOUT_MS });
  await expand(panel, "big.txt");
  await expect(row(panel, "big.txt").getByTestId("review-truncated")).toContainText(`+${BIG_TXT_LINES}`, {
    timeout: UI_TIMEOUT_MS,
  });
  await expand(panel, "huge.bin");
  await expect(row(panel, "huge.bin").getByTestId("review-too-large")).toHaveText("File too large to diff");
  await screenshot(page, "diff-large-truncated", "review");

  const exit = await rawRpc(page, "GetDiff", { threadId });
  if (!exit.ok) throw new Error(`GetDiff failed: ${exit.tag}`);
  const result = exit.value as { files: { path: string; patch: string | null; omitted?: string; kind: string }[] };
  const patchBytes = result.files.reduce((n, f) => n + (f.patch === null ? 0 : Buffer.byteLength(f.patch)), 0);
  const bodyBytes = Buffer.byteLength(JSON.stringify(exit.value));
  expect(patchBytes).toBeLessThanOrEqual(DIFF_TOTAL_MAX_BYTES);

  const t1 = Date.now();
  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const newTabMs = Date.now() - t1;
  await screenshot(page, "diff-large-truncated", "new-tab");
  evidence("diff-large-truncated", {
    stat: shown,
    files: result.files.map((f) => ({ path: f.path, kind: f.kind, omitted: f.omitted ?? null })),
    patchBytes,
    responseBytes: bodyBytes,
    budgetPatchBytes: DIFF_TOTAL_MAX_BYTES,
    paneOpenMs,
    newTabMs,
  });
  expect(paneOpenMs).toBeLessThanOrEqual(RESPOND_WITHIN_MS);
  expect(newTabMs).toBeLessThanOrEqual(RESPOND_WITHIN_MS);
});

test("diff-refresh-cross-thread-and-manual", async () => {
  const r = repo();
  const { page, panel: a } = await openThread(r);
  await waitStat(a, NO_CHANGES);
  await a.getByTestId("composer-input").click();
  await press(page, "Meta+Backslash");
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const draft = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread") });
  await draft.getByTestId("composer-input").fill("echo b");
  await draft.getByTestId("composer-send").click();
  const b = page.locator('[data-testid="chat-panel"][data-thread-id]').nth(1);
  await expect(b).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  await expect(b.getByTestId("composer-stop")).toHaveCount(0, { timeout: TURN_DONE_TIMEOUT_MS });
  const steps: Record<string, string> = { initial: await statText(a) };

  await turn(b, "diff-other");
  await waitStat(a, "+1 −0", CROSS_THREAD_WITHIN_MS);
  steps.afterTurnInB = await statText(a);
  await screenshot(page, "diff-refresh-cross-thread-and-manual", "cross-thread");

  // The turn's own refreshes (both panels, coalesced and trailing) finish before the hand write:
  // one still in flight would read the new file and look like a refresh by itself.
  for (const p of [a, b]) await expect(stat(p)).toHaveAttribute("data-loading", "false", { timeout: UI_TIMEOUT_MS });
  await sleep(TURN_REFRESH_QUIET_MS);
  expect(await statText(a)).toBe("+1 −0");

  // Written by hand (no turn): nothing refreshes by itself.
  writeFileSync(join(r, "by-hand.txt"), "one\ntwo\n");
  for (let waited = 0; waited < UNCHANGED_FOR_MS; waited += UNCHANGED_SAMPLE_MS) {
    expect(await statText(a)).toBe("+1 −0");
    await sleep(UNCHANGED_SAMPLE_MS);
  }
  steps.afterHandWrite = await statText(a);
  await stat(a).click();
  await expect(a.getByTestId("review-pane")).toHaveAttribute("data-state", "ok", { timeout: UI_TIMEOUT_MS });
  await a.getByTestId("review-refresh").click();
  await waitStat(a, "+3 −0");
  await expect(a.getByTestId("review-file")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  steps.afterManualRefresh = await statText(a);
  await screenshot(page, "diff-refresh-cross-thread-and-manual", "manual-refresh");

  writeFileSync(join(r, "by-hand-2.txt"), "three\n");
  await sleep(DIFF_FOCUS_REFRESH_MS);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waitStat(a, "+4 −0");
  steps.afterFocus = await statText(a);
  await screenshot(page, "diff-refresh-cross-thread-and-manual", "focus");
  evidence("diff-refresh-cross-thread-and-manual", steps);
});

test("diff-no-git-and-missing", async () => {
  const r = repo();
  // The Changes button comes with the first change.
  writeFileSync(join(r, "by-hand.txt"), "one\n");
  const { launched, page, panel } = await openThread(r);
  await openReview(panel);
  rmSync(join(r, ".git"), { recursive: true, force: true });
  await panel.getByTestId("composer-input").fill("echo x");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: TURN_DONE_TIMEOUT_MS });
  await expect(panel.getByTestId("review-pane")).toHaveAttribute("data-state", "no-git", { timeout: UI_TIMEOUT_MS });
  await expect(panel.getByTestId("review-no-git")).toContainText("Not a git repository");
  await expect(stat(panel)).toHaveCount(0);
  await screenshot(page, "diff-no-git-and-missing", "no-git");

  // A second project, then its folder deleted entirely.
  const r2 = repo();
  writeFileSync(join(r2, "by-hand.txt"), "one\n");
  await addProject(launched, r2);
  await page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread") }).getByTestId("composer-input").fill("echo y");
  await page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread") }).getByTestId("composer-send").click();
  const second = page.locator(`[data-testid="chat-panel"][data-thread-id]`).filter({ hasText: "echo y" });
  await expect(second).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(second.getByTestId("composer-stop")).toHaveCount(0, { timeout: TURN_DONE_TIMEOUT_MS });
  await openReview(second);
  rmSync(dirname(r2), { recursive: true, force: true });
  // The folder is read again when a turn ends (the turn itself cannot run there).
  await second.getByTestId("composer-input").fill("echo z");
  await second.getByTestId("composer-send").click();
  await expect(second.getByTestId("composer-stop")).toHaveCount(0, { timeout: TURN_DONE_TIMEOUT_MS });
  await expect(second.getByTestId("chat-folder-missing")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(second.getByTestId("review-pane")).toHaveAttribute("data-state", "missing", { timeout: UI_TIMEOUT_MS });
  await expect(stat(second)).toHaveCount(0);
  await screenshot(page, "diff-no-git-and-missing", "missing");
  evidence("diff-no-git-and-missing", {
    noGit: { pane: "no-git", statShown: false },
    missing: { pane: "missing", folderMissingShown: true, statShown: false },
  });
});

test("diff-unborn-head", async () => {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-repo-"));
  tempDirs.push(parent);
  const r = join(parent, "unborn");
  mkdirSync(r);
  git(r, "init", "-q");
  writeFileSync(join(r, "first.md"), "one\ntwo\nthree\n");
  const { page, panel } = await openThread(r);
  await waitStat(panel, "+3 −0");
  await openReview(panel);
  await expect(panel.getByTestId("review-base")).toHaveText("Changes (no commits yet)");
  const files = await reviewFiles(panel);
  expect(files.map((f) => `${f.path}:${f.status}`)).toEqual(["first.md:added"]);
  await screenshot(page, "diff-unborn-head", "review");
  evidence("diff-unborn-head", { stat: await statText(panel), base: "Changes (no commits yet)", files: files.map((f) => f.status) });
});

test("diff-lfs-filtered", async () => {
  const r = repo();
  writeFileSync(join(r, "model.dat"), "version 1\n");
  git(r, "add", "model.dat");
  git(r, "commit", "-q", "-m", "model");
  writeFileSync(join(r, ".gitattributes"), "*.dat filter=lfs diff=lfs merge=lfs -text\n");
  git(r, "add", ".gitattributes");
  git(r, "commit", "-q", "-m", "lfs-tracked");
  // A repo-local `lfs` driver: the test never depends on the owner's global config (or git-lfs).
  git(r, "config", "filter.lfs.clean", "cat");
  git(r, "config", "filter.lfs.smudge", "cat");
  writeFileSync(join(r, "model.dat"), "version 2\nmore\n");
  const before = indexFacts(r);
  const { page, panel } = await openThread(r);
  await openReview(panel);
  await expect(row(panel, "model.dat")).toHaveAttribute("data-kind", "binary", { timeout: UI_TIMEOUT_MS });
  await expand(panel, "model.dat");
  await expect(row(panel, "model.dat").getByTestId("review-binary")).toHaveText("Binary file");
  await expect(row(panel, "model.dat")).toContainText("content not diffed (binary or filtered)");
  await screenshot(page, "diff-lfs-filtered", "review");
  const after = indexFacts(r);
  const lfsDir = existsSync(join(r, ".git/lfs"));
  evidence("diff-lfs-filtered", {
    kind: "binary",
    copy: "Binary file · content not diffed (binary or filtered)",
    lfsDirCreated: lfsDir,
    indexUntouched: JSON.stringify(after) === JSON.stringify(before),
  });
  expect(lfsDir).toBe(false);
  expect(after).toEqual(before);
});

test("diff-unmerged", async () => {
  const r = repo();
  git(r, "checkout", "-q", "-b", "other");
  writeFileSync(join(r, "src/app.ts"), "export const a = 'other';\n");
  git(r, "commit", "-q", "-am", "other");
  git(r, "checkout", "-q", "-");
  writeFileSync(join(r, "src/app.ts"), "export const a = 'main';\n");
  git(r, "commit", "-q", "-am", "main");
  try {
    git(r, "merge", "-q", "other");
  } catch {
    // The conflict is the point.
  }
  const before = indexFacts(r);
  const { page, panel } = await openThread(r);
  await openReview(panel);
  await expect(row(panel, "src/app.ts")).toHaveAttribute("data-status", "unmerged", { timeout: UI_TIMEOUT_MS });
  await expect(row(panel, "src/app.ts").getByTestId("review-conflict")).toHaveText("Conflict");
  await expect(page.getByTestId("app-error")).toHaveCount(0);
  await screenshot(page, "diff-unmerged", "review");
  const after = indexFacts(r);
  evidence("diff-unmerged", { status: "unmerged", label: "Conflict", indexUntouched: JSON.stringify(after) === JSON.stringify(before) });
  expect(after).toEqual(before);
});

test("diff-omitted-files", async () => {
  const r = repo();
  const total = DIFF_MAX_FILES + OVER_MAX_FILES;
  mkdirSync(join(r, "many"));
  for (let i = 0; i < total; i++) writeFileSync(join(r, "many", `n${String(i).padStart(4, "0")}.txt`), `${i}\n`);
  const { page, panel } = await openThread(r);
  await openReview(panel);
  await expect(panel.getByTestId("review-file").first()).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const listed = await panel.getByTestId("review-file").count();
  const totalsText = await panel.getByTestId("review-totals").textContent();
  await panel.getByTestId("review-scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(panel.getByTestId("review-omitted")).toHaveText(`${OVER_MAX_FILES} more files not shown`, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "diff-omitted-files", "omitted");
  evidence("diff-omitted-files", { changedFiles: total, listed, omittedCopy: `${OVER_MAX_FILES} more files not shown`, totals: totalsText });
  expect(listed).toBe(DIFF_MAX_FILES);
  expect(totalsText).toContain(`${total} files`);
});

test("diff-perf-budget", { tag: PERF_TAG }, async () => {
  test.setTimeout(STREAM_DONE_TIMEOUT_MS * 4);
  const r = manyFilesRepo();
  writeFileSync(join(r, "big.txt"), "line of text\n".repeat(BIG_TXT_LINES));
  writeFileSync(join(r, "huge.bin"), `${HUGE_LINE}\n`.repeat(HUGE_LINES));
  const { page, panel } = await openThread(r);
  await installPerfProbes(page);
  await expect(stat(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await rendererCounters(page);
  const nodesBefore = (await rendererCounters(page)).nodes;
  await serverStats(page, true);
  await resetPerf(page);

  await armFirstPaintProbe(page);
  await openReview(panel);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const firstPaintMs = await readFirstPaintProbe(page);
  /** From the click to the first listed file (the list call), for the breakdown. */
  const listedMs = Math.round(await page.evaluate(() => (window as unknown as { __listed: number | null }).__listed ?? -1));
  await sleep(SETTLE_MS * 2);
  const paneDomNodes = await paneNodeCount(panel);
  const mountedDiffHosts = await mountedCount(panel);
  const listed = await panel.getByTestId("review-file").count();
  await screenshot(page, "diff-perf-budget", "opened");

  // Every file expanded (the default expands only the first ~200 KB), then to the bottom.
  await panel.locator('[data-testid="review-file"][data-expanded="false"] > button').evaluateAll((bs) =>
    bs.forEach((b) => (b as HTMLButtonElement).click()),
  );
  const bodies = panel.getByTestId("review-file-body");
  const firstBody = bodies.first();
  const lastBody = bodies.last();
  await panel.getByTestId("review-scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(lastBody).toHaveAttribute("data-mounted", "true", { timeout: UI_TIMEOUT_MS });
  await expect(firstBody).toHaveAttribute("data-mounted", "false", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "diff-perf-budget", "bottom");
  for (let i = 0; i < REFRESH_CLICKS; i++) {
    await panel.getByTestId("review-refresh").click();
    await expect(panel.getByTestId("review-pane")).toHaveAttribute("data-loading", "false", { timeout: UI_TIMEOUT_MS });
  }
  const patchBytesPeak = Number(await panel.getByTestId("review-pane").getAttribute("data-patch-bytes-peak"));
  const perf = await readPerf(page);
  const server = await serverStats(page);

  await stat(panel).click();
  await expect(panel.getByTestId("review-pane")).toHaveCount(0);
  await sleep(SETTLE_MS * 2);
  await rendererCounters(page);
  const nodesAfter = (await rendererCounters(page)).nodes;
  await screenshot(page, "diff-perf-budget", "closed");
  const values = {
    firstPaintMs,
    paneDomNodes,
    mountedDiffHosts,
    patchBytesPeak,
    serverLoopDelayMaxMs: server.loopDelayMaxMs,
    rendererLongTaskMaxMs: perf.longTaskMaxMs,
    nodesGrowthAfterClose: nodesAfter - nodesBefore,
    listedFiles: listed,
    listedMs,
    longTasks: perf.longTasks,
    serverLoopDelayP99Ms: server.loopDelayP99Ms,
  };
  evidence("diff-perf-budget", { ...values, nodesBefore, nodesAfter });
  expect(listed).toBe(MANY_FILES + 2);
  recordPerf("diff-perf-budget", values, {
    firstPaintMs: REVIEW_FIRST_PAINT_MAX_MS,
    paneDomNodes: REVIEW_DOM_NODES_MAX,
    mountedDiffHosts: MANY_FILES - 1,
    patchBytesPeak: CLIENT_PATCH_MAX_BYTES,
    serverLoopDelayMaxMs: SERVER_LOOP_MAX_MS,
    rendererLongTaskMaxMs: RENDERER_LONG_TASK_MAX_MS,
    nodesGrowthAfterClose: LEAK_NODES_SLACK,
  });
});

test("diff-csp-and-workers", async () => {
  const r = repo();
  writeFileSync(join(r, "src/gone.ts"), "export const gone = true;\n");
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "gone");
  const { page, panel } = await openThread(r);
  const csp = await cspViolations(page);
  await turn(panel, "diff-mixed");
  await openReview(panel);
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await panel.getByTestId("review-style").getByRole("button", { name: "unified" }).click();
  await expect(firstPaintedLine(panel)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await sleep(SETTLE_MS);
  const seen = await csp.read();
  await screenshot(page, "diff-csp-and-workers", "rendered");
  evidence("diff-csp-and-workers", {
    cspViolations: seen.violations,
    cspConsoleLines: seen.consoleCsp,
    workersConstructed: seen.workers,
  });
  expect(seen).toEqual({ violations: 0, workers: 0, consoleCsp: 0 });
});

test("diff-rpc-limits", async () => {
  const r = repo();
  const { page } = await openThread(r);
  const unknown = "thread-that-does-not-exist";
  const summary = await rawRpc(page, "GetDiffSummary", { threadId: unknown });
  const diff = await rawRpc(page, "GetDiff", { threadId: unknown });
  await screenshot(page, "diff-rpc-limits", "app");
  const tags = { GetDiffSummary: summary.ok ? "ok" : summary.tag, GetDiff: diff.ok ? "ok" : diff.tag };
  evidence("diff-rpc-limits", tags);
  expect(tags).toEqual({ GetDiffSummary: "NotFound", GetDiff: "NotFound" });
});
