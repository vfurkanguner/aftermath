import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { panelOf, press, sendIn, tabOf } from "./helpers/dock";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { addProjectRpc, echoTurn, P9_FIXTURES_DIR } from "./helpers/phase9";
import { seedMediaRepo } from "./helpers/media";
import { launchPerf } from "./helpers/perf";
import { addProject, makeGitRepo, serverPid } from "./helpers/project";
import { createReporter, mergePerf, PERF_TAG, perfOk, readBudgetsFile } from "./helpers/report";
import { LONG_THREAD_SEED, onlyProjectId, replyHeading, seedLongThread } from "./helpers/seed";

/*
 * Phase 8, Task 4: the phase-4b leftovers M8-M10, on the real built app (hidden windows).
 *  - minors-finished-turn-visibility (M8): below the virtualization switch a finished turn the
 *    viewport does not reach is skipped by `content-visibility: auto`; find-in-page, select-all
 *    copy and scrolling to it still work, and nothing moves.
 *  - minors-virtualize-switch-no-hitch (M9): the thread crossing 40 turns while a turn streams
 *    swaps no component, remounts no turn and moves no pinned bottom.
 *  - minors-react-virtual-pinned (M10): `@tanstack/react-virtual` is exactly 3.14.28, once.
 */

const PHASE = "phase-8";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

const CONNECT_TIMEOUT_MS = 20_000;
const OPEN_TIMEOUT_MS = 30_000;
const UI_TIMEOUT_MS = 10_000;
const STREAM_DONE_TIMEOUT_MS = 90_000;
const SEEDED_TEST_TIMEOUT_MS = 240_000;
const FRAME_SETTLE_MS = 300;
/** A thread below the switch (`VIRTUALIZE_MIN_TURNS` is 40), and the one just under it. */
const BELOW_SWITCH_TURNS = 30;
const JUST_BELOW_SWITCH_TURNS = 39;
const STREAM_FIXTURE = "stream-long";
/** Turn 2: off screen when the thread opens at its end. */
const SKIPPED_TURN = 2;
/** The turn right below it, the reader's anchor. */
const ANCHOR_TURN = 3;
/** Scroll steps toward the skipped turn, in px. */
const SCROLL_STEP_PX = 120;
const MAX_SCROLL_STEPS = 400;
/**
 * Probes read fractional rects, and the virtualizer rounds item sizes to whole pixels, so "does
 * not move" means within one pixel.
 */
const SUBPIXEL_TOLERANCE_PX = 1;
/** The anchor's content offset may move by at most this much when the skipped turn renders. */
const ANCHOR_MOVE_MAX_PX = SUBPIXEL_TOLERANCE_PX;
/** A rendered finished turn keeps its height to within this after a trip out of view and back. */
const KEPT_HEIGHT_TOLERANCE_PX = SUBPIXEL_TOLERANCE_PX;
/** The page-side sampling bound while following the switch. */
const BOTTOM_SLACK_PX = 4;


const REACT_VIRTUAL = "@tanstack/react-virtual";
const REACT_VIRTUAL_PIN = "3.14.28";
/**
 * `turn-list.tsx` patches `shouldAdjustScrollPositionOnItemSizeChange` on the virtualizer
 * instance, an internal of the transitive `@tanstack/virtual-core`. react-virtual resolves it
 * with a caret, so the lockfile's resolution is the pin: a bump fails here, and whoever bumps it
 * re-checks that patch (and `measureElement`'s re-observe on re-show) first.
 */
const VIRTUAL_CORE = "@tanstack/virtual-core";
const VIRTUAL_CORE_RESOLVED = "3.19.13";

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

/** Seeds a `turns`-turn thread into a fresh data dir, relaunches, and opens it in an empty dock. */
async function openSeeded(turns: number): Promise<{ launched: Launched; page: Page; panel: Locator; threadId: string }> {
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
  await expect(
    panel.getByTestId("message-assistant").filter({
      has: page.getByRole("heading", { name: replyHeading(turns), exact: true }),
    }),
  ).toBeInViewport({ timeout: OPEN_TIMEOUT_MS });
  return { launched, page, panel, threadId };
}

type ScrollState = { top: number; client: number; fromBottom: number };

const scrollState = (panel: Locator): Promise<ScrollState> =>
  panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')?.firstElementChild;
    if (!(el instanceof HTMLElement)) throw new Error("no log scroll element");
    return { top: el.scrollTop, client: el.clientHeight, fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop };
  });

/** Turn `n` (1-based) as the wrapper the list renders for it, in both modes. */
const turnWrapper = (panel: Locator, n: number): Locator => panel.locator(`[data-turn-key][data-index="${n - 1}"]`);

/** `checkVisibility({ contentVisibilityAuto: true })` of turn `n`'s content: false means skipped. */
const renders = (panel: Locator, n: number): Promise<boolean> =>
  turnWrapper(panel, n).evaluate((w) => {
    // The turn element is the skip root and always "visible" itself; what it skips is its content.
    const content = w.querySelector("[data-turn-state]")?.firstElementChild;
    if (!(content instanceof HTMLElement)) throw new Error("no turn content element");
    return content.checkVisibility({ contentVisibilityAuto: true });
  });

/** The wrapper's offset from the scroll content's top, and its height. */
const placeOf = (panel: Locator, n: number): Promise<{ top: number; height: number }> =>
  turnWrapper(panel, n).evaluate((w) => {
    const scroller = w.closest<HTMLElement>(".turn-scroll");
    if (scroller === null) throw new Error("no scroller");
    return {
      top: w.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
      height: w.getBoundingClientRect().height,
    };
  });

const setScrollTop = (panel: Locator, top: number): Promise<void> =>
  panel.evaluate((root, value) => {
    const el = root.querySelector('[role="log"]')?.firstElementChild as HTMLElement;
    el.scrollTop = value;
  }, top);

const nextFrames = (page: Page, n = 3): Promise<void> =>
  page.evaluate(
    (count) =>
      new Promise<void>((resolveFrames) => {
        let left = count;
        const tick = (): void => (--left <= 0 ? resolveFrames() : void requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
    n,
  );

const scrollToEnd = async (page: Page, panel: Locator): Promise<void> => {
  await panel.getByRole("button", { name: /scroll to bottom/i }).click({ timeout: 2_000 }).catch(() => undefined);
  await setScrollTop(panel, 1e9);
  await nextFrames(page);
  await expect.poll(async () => (await scrollState(panel)).fromBottom, { timeout: UI_TIMEOUT_MS }).toBeLessThanOrEqual(BOTTOM_SLACK_PX);
};

// ---------------------------------------------------------------- M8

test("minors-finished-turn-visibility", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const { launched, page, panel } = await openSeeded(BELOW_SWITCH_TURNS);
  const word = replyHeading(SKIPPED_TURN);
  const t = "minors-finished-turn-visibility";
  expect(await panel.locator("[data-virtual-turns]").count(), "below the switch the list is in flow").toBe(0);
  const lastKept = await placeOf(panel, BELOW_SWITCH_TURNS);
  await scrollToEnd(page, panel);

  // 1. An off-screen finished turn is skipped.
  const skippedAtBottom = !(await renders(panel, SKIPPED_TURN));
  expect(skippedAtBottom).toBe(true);
  await screenshot(page, t, "skipped-offscreen");

  // 2. Find-in-page reports the match and, once it is active, the turn renders.
  const found = await launched.app.evaluate(async ({ BrowserWindow }, text) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    return await new Promise<{ matches: number; activeMatchOrdinal: number }>((done) => {
      const onResult = (_e: unknown, result: { finalUpdate: boolean; matches: number; activeMatchOrdinal: number }): void => {
        if (!result.finalUpdate) return;
        wc.off("found-in-page", onResult);
        done({ matches: result.matches, activeMatchOrdinal: result.activeMatchOrdinal });
      };
      wc.on("found-in-page", onResult);
      wc.findInPage(text);
    });
  }, word);
  expect(found.matches).toBeGreaterThanOrEqual(1);
  await nextFrames(page);
  await expect.poll(() => renders(panel, SKIPPED_TURN), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await screenshot(page, t, "find-activated");
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.stopFindInPage("clearSelection"));
  await scrollToEnd(page, panel);
  expect(await renders(panel, SKIPPED_TURN)).toBe(false);

  // 3. Select all, copy: the skipped turn's word is on the clipboard.
  await launched.app.evaluate(({ clipboard }) => clipboard.clear());
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Meta+KeyA");
  await page.keyboard.press("Meta+KeyC");
  await expect
    .poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: UI_TIMEOUT_MS })
    .toContain(word);
  await screenshot(page, t, "select-all-copied");
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await scrollToEnd(page, panel);

  // 4. Scrolling the skipped turn into view moves the anchor (the turn below it) by 0 px.
  await setScrollTop(panel, 1e9);
  const anchorAtStart = await placeOf(panel, ANCHOR_TURN);
  const trail: { top: number; renders: boolean; anchorTop: number }[] = [];
  let anchorBefore = anchorAtStart.top;
  let anchorMovePx = 0;
  let wasRendered = await renders(panel, SKIPPED_TURN);
  for (let step = 0; step < MAX_SCROLL_STEPS; step++) {
    const { top } = await scrollState(panel);
    await setScrollTop(panel, Math.max(0, top - SCROLL_STEP_PX));
    await nextFrames(page, 2);
    const now = await renders(panel, SKIPPED_TURN);
    const anchor = await placeOf(panel, ANCHOR_TURN);
    if (now && !wasRendered) anchorMovePx = Math.max(anchorMovePx, Math.abs(anchor.top - anchorBefore));
    trail.push({ top: (await scrollState(panel)).top, renders: now, anchorTop: anchor.top });
    wasRendered = now;
    anchorBefore = anchor.top;
    if (now && (await turnWrapper(panel, SKIPPED_TURN).isVisible()) && (await panel.getByText(word, { exact: true }).first().isVisible().catch(() => false))) break;
  }
  expect(wasRendered).toBe(true);
  expect(anchorMovePx).toBeLessThanOrEqual(ANCHOR_MOVE_MAX_PX);
  await screenshot(page, t, "skipped-turn-in-view");

  // 5. A finished turn that was on screen keeps its height after leaving the view and returning.
  await scrollToEnd(page, panel);
  await nextFrames(page, 5);
  const keptBefore = await placeOf(panel, BELOW_SWITCH_TURNS);
  await setScrollTop(panel, 0);
  await sleep(FRAME_SETTLE_MS);
  const skippedWhileAway = !(await renders(panel, BELOW_SWITCH_TURNS));
  await scrollToEnd(page, panel);
  await nextFrames(page, 5);
  const keptAfter = await placeOf(panel, BELOW_SWITCH_TURNS);
  expect(skippedWhileAway).toBe(true);
  expect(Math.abs(keptAfter.height - keptBefore.height)).toBeLessThanOrEqual(KEPT_HEIGHT_TOLERANCE_PX);
  await screenshot(page, t, "kept-height");

  evidence(t, {
    test: t,
    thread: { turns: BELOW_SWITCH_TURNS, virtualized: false },
    skippedWhenOffscreen: skippedAtBottom,
    find: { word, ...found },
    clipboardContainsWord: true,
    anchor: { turn: ANCHOR_TURN, startTop: anchorAtStart.top, maxMovePx: anchorMovePx, budgetPx: ANCHOR_MOVE_MAX_PX, steps: trail.length },
    lastTurnAtOpen: lastKept,
    keptHeight: { beforePx: keptBefore.height, afterPx: keptAfter.height, skippedWhileAway },
  });
});

// ---------------------------------------------------------------- M9

type SwitchProbe = {
  switchedAt: number | null;
  longTaskMaxMs: number;
  longTasksInWindow: number;
  flipFrameShiftPx: number;
  followMaxMovePx: number;
  newlyRenderedAtFlip: number;
  newlyRenderedDetail: string;
  mountedAtFlip: number;
  runningRemounts: number;
  finishedRemounts: number;
  longTaskControlMs: number;
  runningSeen: boolean;
  /** Frames where the running reply's text was shorter than the previous frame's. */
  textShrinks: number;
  textRewrites: number;
  finalText: string;
  samples: number;
};

/** From 100 ms before the switch frame to this long after it. */
const SWITCH_WINDOW_MS = 500;
/** The pinned bottom is judged over the switch frame and this many frames after it (the stream's own growth follows later). */
const SWITCH_JUMP_FRAMES = 6;
/** Turns rendered in full are counted over the flip frame and this many frames after it. */
const SWITCH_RENDER_FRAMES = 2;
const SWITCH_LEAD_MS = 100;
/** The positive-control busy loop run right after the longtask observer starts. */
const LONG_TASK_CONTROL_MS = 120;
/** The control is seen when the observer reports a task at least this long overlapping it. */
const LONG_TASK_CONTROL_MIN_MS = 100;
/** The last finished turns before the send whose wrapper nodes must survive the switch. */
const WATCHED_FINISHED_TURNS = 3;

/** Installs the page-side recorder (the probe lives in `window`, never in the app). */
async function installSwitchProbe(page: Page, firstWatchedIndex: number): Promise<void> {
  await page.evaluate(
    ({ windowMs, leadMs, watchedFrom, watchedCount, jumpFrames, renderFrames, controlMs }) => {
      type Probe = Record<string, number | boolean | string | null>;
      const log = document.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
      const watched = Array.from({ length: watchedCount }, (_, i) => {
        const index = watchedFrom + i;
        return { index, ref: new WeakRef(document.querySelector(`[data-turn-key][data-index="${index}"]`)!) };
      });
      let runningRef: WeakRef<Element> | null = null;
      let switchedAt: number | null = null;
      const tasks: { start: number; dur: number }[] = [];
      const probe: Probe = {
        runningRemounts: 0,
        finishedRemounts: 0,
        runningSeen: false,
        textShrinks: 0,
        textRewrites: 0,
        finalText: "",
        samples: 0,
        flipFrameShiftPx: 0,
        followMaxMovePx: 0,
        newlyRenderedAtFlip: 0,
        newlyRenderedDetail: "[]",
        mountedAtFlip: 0,
      };
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) tasks.push({ start: e.startTime, dur: e.duration });
      }).observe({ type: "longtask", buffered: false });
      // Positive control: one known long task right after the observer starts. The test requires
      // the observer to report it (a broken or unsupported observer would otherwise read 0 for
      // ever), and the switch window leaves it out.
      // A task of its own (a timer), as the app's work would be: the evaluate that installs the
      // observer is not one the observer reports.
      let controlStart = Number.POSITIVE_INFINITY;
      let controlEnd = Number.NEGATIVE_INFINITY;
      setTimeout(() => {
        controlStart = performance.now();
        while (performance.now() - controlStart < controlMs) {
          /* busy: the control long task */
        }
        controlEnd = performance.now();
      }, 0);
      const isControl = (t: { start: number; dur: number }): boolean => t.start <= controlEnd && t.start + t.dur >= controlStart;
      let lastFromBottom: number | null = null;
      let lastText = "";
      let alive = true;
      let renderedBefore = new Set<string>();
      const newlyRendered = new Set<string>();
      const details: Record<string, unknown>[] = [];
      let framesSinceSwitch = 0;
      // The running reply carries a transient loader row (`turn-running`) that comes and goes with
      // each update; it is chrome, not reply text, so it is dropped by node and the reply's own
      // text must only ever grow.
      const replyText = (message: Element | null): string => {
        if (message === null) return "";
        const copy = message.cloneNode(true) as Element;
        for (const loader of copy.querySelectorAll('[data-testid="turn-running"]')) loader.remove();
        return (copy.textContent ?? "").replace(/\s+/g, "");
      };
      const frame = (): void => {
        if (!alive) return;
        const now = performance.now();
        if (switchedAt === null && document.querySelector("[data-virtual-turns]") !== null) switchedAt = now;
        const fromBottom = log.scrollHeight - log.clientHeight - log.scrollTop;
        if (switchedAt !== null) framesSinceSwitch++;
        if (switchedAt !== null && framesSinceSwitch >= 1 && framesSinceSwitch <= renderFrames + 1) {
          probe.flipFrameShiftPx = Math.max(probe.flipFrameShiftPx as number, Math.abs(fromBottom));
          // Each judged frame's raw distance and its inputs (fractional scroll positions included).
          probe.flipFrames = `${probe.flipFrames ?? ""}${framesSinceSwitch}:${fromBottom}(sh ${log.scrollHeight} ch ${log.clientHeight} st ${log.scrollTop}) `;
        }
        if (switchedAt !== null && lastFromBottom !== null) {
          const move = Math.abs(fromBottom - lastFromBottom);
          
          if (framesSinceSwitch <= jumpFrames) probe.followMaxMovePx = Math.max(probe.followMaxMovePx as number, move);
        }
        const renderedKeys = (): Set<string> =>
          new Set(
            [...document.querySelectorAll("[data-turn-key]")]
              .filter((w) => {
                const content = w.querySelector("[data-turn-state]")?.firstElementChild;
                return content instanceof HTMLElement && content.checkVisibility({ contentVisibilityAuto: true });
              })
              .map((w) => w.getAttribute("data-turn-key")!),
          );
        if (switchedAt === null) renderedBefore = renderedKeys();
        else if (framesSinceSwitch <= renderFrames + 1) {
          for (const key of renderedKeys()) {
            if (renderedBefore.has(key) || newlyRendered.has(key)) continue;
            newlyRendered.add(key);
            // Where the turn is, in viewports from the view's edge (0 = in view), and whether the
            // list promoted it: a turn the browser renders by itself sits within its own margin.
            const w = document.querySelector(`[data-turn-key="${key}"]`)!;
            const r = w.getBoundingClientRect();
            const v = log.getBoundingClientRect();
            const distance = r.bottom < v.top ? v.top - r.bottom : r.top > v.bottom ? r.top - v.bottom : 0;
            details.push({ index: Number(w.getAttribute("data-index")), frame: framesSinceSwitch, viewports: Math.round((distance / v.height) * 100) / 100, promoted: w.hasAttribute("data-turn-measured"), running: w.querySelector('[data-turn-state="running"]') !== null });
          }
          probe.newlyRenderedAtFlip = newlyRendered.size;
          probe.newlyRenderedDetail = JSON.stringify(details);
          probe.mountedAtFlip = Math.max(probe.mountedAtFlip as number, document.querySelectorAll("[data-virtual-turns] > [data-turn-key]").length);
        }
        const running = document.querySelector('[data-turn-key] [data-turn-state="running"]')?.closest("[data-turn-key]") ?? null;
        if (running !== null) {
          probe.runningSeen = true;
          if (runningRef === null) runningRef = new WeakRef(running);
          else if (runningRef.deref() !== running) {
            probe.runningRemounts = (probe.runningRemounts as number) + 1;
            runningRef = new WeakRef(running);
          }
          const text = replyText(running.querySelector('[data-testid="message-assistant"]'));
          if (!text.startsWith(lastText)) {
            probe.textRewrites = (probe.textRewrites as number) + 1;
            if ((probe.textRewrites as number) <= 3) {
              let d = 0;
              while (d < text.length && d < lastText.length && text[d] === lastText[d]) d++;
              probe[`rewrite${probe.textRewrites}`] = `at ${d}: was ${JSON.stringify(lastText.slice(Math.max(0, d - 20), d + 30))} now ${JSON.stringify(text.slice(Math.max(0, d - 20), d + 30))} (len ${lastText.length} -> ${text.length})`;
            }
          }
          if (text.length < lastText.length) probe.textShrinks = (probe.textShrinks as number) + 1;
          lastText = text;
          probe.finalText = text;
        }
        for (const w of watched) {
          const current = document.querySelector(`[data-turn-key][data-index="${w.index}"]`);
          if (current !== null && w.ref.deref() !== current) {
            probe.finishedRemounts = (probe.finishedRemounts as number) + 1;
            w.ref = new WeakRef(current);
          }
        }
        probe.samples = (probe.samples as number) + 1;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      (window as unknown as { __switch: unknown }).__switch = {
        stop: () => {
          alive = false;
        },
        read: () => {
          const inWindow =
            switchedAt === null
              ? []
              : tasks.filter((t) => !isControl(t) && t.start + t.dur >= switchedAt! - leadMs && t.start <= switchedAt! + windowMs);
          const control = tasks.filter(isControl);
          return {
            ...probe,
            longTaskControlMs: control.length === 0 ? 0 : Math.max(...control.map((t) => t.dur)),
            switchedAt,
            longTaskMaxMs: inWindow.length === 0 ? 0 : Math.max(...inWindow.map((t) => t.dur)),
            longTasksInWindow: inWindow.length,
          };
        },
      };
    },
    { windowMs: SWITCH_WINDOW_MS, leadMs: SWITCH_LEAD_MS, jumpFrames: SWITCH_JUMP_FRAMES, renderFrames: SWITCH_RENDER_FRAMES, watchedFrom: firstWatchedIndex, watchedCount: WATCHED_FINISHED_TURNS, controlMs: LONG_TASK_CONTROL_MS },
  );
  // The observer must see the control task before the switch is measured with it.
  await expect
    .poll(
      () => page.evaluate(() => (window as unknown as { __switch: { read: () => { longTaskControlMs: number } } }).__switch.read().longTaskControlMs),
      { message: "the longtask observer reports the positive-control task", timeout: UI_TIMEOUT_MS },
    )
    .toBeGreaterThanOrEqual(LONG_TASK_CONTROL_MIN_MS);
}

type Budget = { max: number; hard?: boolean };
const BUDGETS_SECTION = "phase-8";
const SWITCH_BUDGET_PREFIX = "virtualize-switch";

/** The switch budgets (`max` and `hard`), read from `e2e/perf/budgets.json`: one place for the numbers. */
function switchBudgets(metrics: readonly string[]): Record<string, Required<Budget>> {
  const file = readBudgetsFile() as Record<string, Record<string, Budget>>;
  return Object.fromEntries(
    metrics.map((m) => {
      const entry = file[BUDGETS_SECTION]?.[`${SWITCH_BUDGET_PREFIX}.${m}`];
      expect(entry, `budgets.json "${BUDGETS_SECTION}" has no ${SWITCH_BUDGET_PREFIX}.${m}`).toBeDefined();
      return [m, { max: entry!.max, hard: entry!.hard === true }];
    }),
  );
}

type PersistedRow = { seq: number; turnId: string; type: string; text: string };

/** The thread's persisted rows in seq order (read-only; WAL lets the app keep running). */
function persistedRows(dataDir: string, threadId: string): PersistedRow[] {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT seq, turn_id AS turnId, type, body FROM messages WHERE thread_id = ? ORDER BY seq")
      .all(threadId) as { seq: number; turnId: string; type: string; body: string }[];
    return rows.map((r) => ({ seq: Number(r.seq), turnId: r.turnId, type: r.type, text: String((JSON.parse(r.body) as { text?: unknown }).text ?? "") }));
  } finally {
    db.close();
  }
}

/**
 * A pinned 39-turn thread streams its 40th turn across the virtualization switch. `reshow` first
 * hides the panel (a new tab) and shows it again, which detaches it from the document.
 */
async function crossSwitch(t: string, reshow: boolean): Promise<void> {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const { launched, page, panel, threadId } = await openSeeded(JUST_BELOW_SWITCH_TURNS);
  await scrollToEnd(page, panel);
  expect(await panel.locator("[data-virtual-turns]").count(), "39 turns are still in flow").toBe(0);
  await screenshot(page, t, "pinned-39-turns");

  if (reshow) {
    await press(page, "Meta+KeyT");
    await expect(panelOf(page, threadId)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
    await screenshot(page, t, "other-tab");
    await tabOf(page, threadId).click();
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT_MS });
    await scrollToEnd(page, panel);
    await screenshot(page, t, "shown-again-pinned");
  }

  await installSwitchProbe(page, JUST_BELOW_SWITCH_TURNS - WATCHED_FINISHED_TURNS);
  await sendIn(panel, `${STREAM_FIXTURE} s`);
  await expect(panel.locator("[data-virtual-turns]")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, t, "switched-to-virtual");
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
  await nextFrames(page, 5);
  await screenshot(page, t, "stream-finished");

  const probe = (await page.evaluate(() => (window as unknown as { __switch: { read: () => unknown } }).__switch.read())) as SwitchProbe;
  await page.evaluate(() => (window as unknown as { __switch: { stop: () => void } }).__switch.stop());
  expect(probe.switchedAt, "the switch frame was seen").not.toBeNull();
  expect(probe.runningSeen).toBe(true);
  expect(probe.textRewrites, "every frame's reply text extends the previous frame's").toBe(0);
  expect((await scrollState(panel)).fromBottom).toBeLessThanOrEqual(BOTTOM_SLACK_PX);

  // Seq continuity: the thread's persisted seqs have no gap, and the reply the page ended with
  // is exactly the text of the persisted deltas (nothing dropped, nothing doubled).
  const rows = persistedRows(launched.dataDir, threadId);
  const gaps = rows.filter((r, i) => i > 0 && r.seq !== rows[i - 1]!.seq + 1).length;
  const lastTurn = rows.filter((r) => r.turnId === rows.at(-1)!.turnId);
  const persistedText = lastTurn
    .filter((r) => r.type === "text-delta")
    .map((r) => r.text)
    .join("")
    .replace(/\s+/g, "");
  expect(gaps, "no seq gap in the persisted thread").toBe(0);
  expect(persistedText.length).toBeGreaterThan(0);
  // The probe's last sample is of the running turn; the finished turn's text is read afresh.
  const finishedText = await page.evaluate(() => {
    const turns = document.querySelectorAll("[data-turn-key]");
    const message = turns[turns.length - 1]?.querySelector('[data-testid="message-assistant"]');
    if (!message) return "";
    const copy = message.cloneNode(true) as Element;
    for (const loader of copy.querySelectorAll('[data-testid="turn-running"]')) loader.remove();
    return (copy.textContent ?? "").replace(/\s+/g, "");
  });
  expect(finishedText).toBe(persistedText);
  expect(persistedText.startsWith(probe.finalText), "the last running frame is a prefix of the persisted reply").toBe(true);

  const metrics = {
    VIRTUALIZE_SWITCH_LONG_TASK_MAX_MS: probe.longTaskMaxMs,
    VIRTUALIZE_SWITCH_SCROLL_JUMP_PX: probe.flipFrameShiftPx,
    VIRTUALIZE_SWITCH_RUNNING_REMOUNTS: probe.runningRemounts,
    VIRTUALIZE_SWITCH_FINISHED_REMOUNTS: probe.finishedRemounts,
    [`VIRTUALIZE_SWITCH_FLIP_NEWLY_RENDERED_TURNS${reshow ? "_AFTER_RESHOW" : ""}`]: probe.newlyRenderedAtFlip,
  };
  // Measured, not budgeted: the follow of the stream's own growth after the flip, how many turns
  // the flip mounted, and the long-task observer's positive control.
  const measured = {
    followMaxMovePx: probe.followMaxMovePx,
    mountedAtFlip: probe.mountedAtFlip,
    newlyRenderedDetail: probe.newlyRenderedDetail,
    longTaskControlMs: probe.longTaskControlMs,
  };
  expect(probe.newlyRenderedAtFlip, "the flip does not render every mounted turn in one frame").toBeLessThan(probe.mountedAtFlip);
  const budgets = switchBudgets(Object.keys(metrics));
  writePerf(t, metrics, budgets, measured);
  evidence(t, {
    test: t,
    reshowFirst: reshow,
    note: "A thread runs one turn at a time and the turn count includes the running one, so the running turn is born in the flip commit: a running turn that exists before the flip is unreachable. VIRTUALIZE_SWITCH_RUNNING_REMOUNTS therefore proves its stability from the flip to the end (budgeted, hard 0); finishedRemounts proves the turns mounted BEFORE the flip keep their nodes (budgeted).",
    probe: { ...probe, finalText: `${probe.finalText.length} chars` },
    persisted: { rows: rows.length, gaps, textChars: persistedText.length },
    metrics,
    measured,
    budgets,
  });
  for (const [name, value] of Object.entries(metrics))
    expect.soft(value, `${name} = ${value}`).toBeLessThanOrEqual(budgets[name]!.max);
}

test("minors-virtualize-switch-no-hitch", { tag: PERF_TAG }, () => crossSwitch("minors-virtualize-switch-no-hitch", false));
test("minors-virtualize-switch-after-reshow", { tag: PERF_TAG }, () => crossSwitch("minors-virtualize-switch-after-reshow", true));

/** Merges this test's metrics into `artifacts/phase-8/perf.json` (the shared `mergePerf`). */
function writePerf(
  test: string,
  values: Record<string, number>,
  budgets: Record<string, Required<Budget>>,
  measured: Record<string, number | string>,
): void {
  mergePerf(
    PHASE,
    test,
    Object.fromEntries(
      Object.entries(budgets).map(([k, b]) => [k, { value: values[k] ?? null, budget: b.max, ok: perfOk(values[k], b.max), hard: b.hard }]),
    ),
    measured,
  );
}

// ---------------------------------------------------------------- the follow guard lets go

/** The slow 12-section reply (about 15 s), so the stream outlasts the guard's settle window. */
const GUARD_FIXTURE = "stream-perf";
/** The guard's own settle window is over by then (`SETTLE_MAX_MS` is one second). */
const PAST_SETTLE_MS = 1_800;
const HOLD_MS = 2_000;
const HOLD_STEP_MS = 100;
/** A PageUp scrolls by most of a viewport; less than this means the key did not scroll the log. */
const KEY_MOVED_MIN_PX = 100;
/** Keys scroll smoothly: the view is read once the animation is over. */
const KEY_SCROLL_SETTLE_MS = 600;
/** How far inside the scroller's edge a scrollbar drag starts and ends. */
const SCROLLBAR_EDGE_PX = 3;

/** Opens 39 turns, streams the 40th past the flip, and waits until the settle window is over. */
async function streamPastFlip(t: string) {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const opened = await openSeeded(JUST_BELOW_SWITCH_TURNS);
  const { page, panel } = opened;
  await scrollToEnd(page, panel);
  await sendIn(panel, `${GUARD_FIXTURE} g`);
  await expect(panel.locator("[data-virtual-turns]")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await sleep(PAST_SETTLE_MS);
  await expect(panel.getByTestId("turn-running")).toHaveCount(1);
  await screenshot(page, t, "streaming-past-flip");
  return opened;
}

/** The earliest turn the flip left mounted, with its heading word. */
const earliestMounted = (panel: Locator): Promise<{ index: number; word: string }> =>
  panel.evaluate((root) => {
    const indexes = [...root.querySelectorAll("[data-virtual-turns] > [data-turn-key]")].map((w) => Number(w.getAttribute("data-index")));
    const index = Math.min(...indexes);
    return { index, word: `Reply ${String(index + 1).padStart(3, "0")}` };
  });

/** The smallest distance from the bottom over `HOLD_MS`, sampled in the page. */
async function holdAway(panel: Locator): Promise<{ first: number; min: number; client: number; running: boolean }> {
  let min = Infinity;
  let first = -1;
  let client = 0;
  for (let waited = 0; waited < HOLD_MS; waited += HOLD_STEP_MS) {
    const st = await scrollState(panel);
    if (first < 0) first = st.fromBottom;
    min = Math.min(min, st.fromBottom);
    client = st.client;
    await sleep(HOLD_STEP_MS);
  }
  return { first, min, client, running: (await panel.getByTestId("turn-running").count()) > 0 };
}

test("minors-guard-find-in-page-stays", async () => {
  const t = "minors-guard-find-in-page-stays";
  const { launched, page, panel } = await streamPastFlip(t);
  const target = await earliestMounted(panel);
  const found = await launched.app.evaluate(({ BrowserWindow }, text) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    return new Promise<number>((done) => {
      const onResult = (_e: unknown, r: { finalUpdate: boolean; matches: number }): void => {
        if (!r.finalUpdate) return;
        wc.off("found-in-page", onResult);
        done(r.matches);
      };
      wc.on("found-in-page", onResult);
      wc.findInPage(text);
    });
  }, target.word);
  expect(found).toBeGreaterThanOrEqual(1);
  await screenshot(page, t, "found");
  const held = await holdAway(panel);
  expect(held.running, "the stream is still running while the view is held").toBe(true);
  expect(held.min, "the view stays at the match, not pulled back to the bottom").toBeGreaterThan(held.client);
  await screenshot(page, t, "held");
  evidence(t, { test: t, target, matches: found, held });
});

test("minors-guard-scroll-into-view-stays", async () => {
  const t = "minors-guard-scroll-into-view-stays";
  const { page, panel } = await streamPastFlip(t);
  const target = await earliestMounted(panel);
  await panel.locator(`[data-turn-key][data-index="${target.index}"]`).evaluate((w) => w.scrollIntoView({ block: "start" }));
  await screenshot(page, t, "jumped");
  const held = await holdAway(panel);
  expect(held.running).toBe(true);
  expect(held.min, "a programmatic jump to a turn stays").toBeGreaterThan(held.client);
  await screenshot(page, t, "held");
  evidence(t, { test: t, target, held });
});

/** Scrolls the log up with no input event at all (what find-in-page, anchors and jumps do). */
const scrollUpProgrammatically = (panel: Locator): Promise<void> =>
  panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
    el.scrollTop = 0;
  });

async function hideAndShow(page: Page, panel: Locator, threadId: string, t: string, step: string): Promise<void> {
  await press(page, "Meta+KeyT");
  await expect(panelOf(page, threadId)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, t, `${step}-other-tab`);
  await tabOf(page, threadId).click();
  await expect(panel).toBeVisible({ timeout: UI_TIMEOUT_MS });
}

test("minors-guard-reattached-twice-then-programmatic-scroll-up-stays", async () => {
  const t = "minors-guard-reattached-twice-then-programmatic-scroll-up-stays";
  const { page, panel, threadId } = await streamPastFlip(t);
  // The panel is detached and re-attached twice mid-stream: a guard bound to the element it first
  // saw, or one that survives the hide, would pin a later programmatic jump back to the bottom.
  await hideAndShow(page, panel, threadId, t, "first");
  await hideAndShow(page, panel, threadId, t, "second");
  await sleep(PAST_SETTLE_MS);
  await expect(panel.getByTestId("turn-running")).toHaveCount(1);
  await scrollUpProgrammatically(panel);
  await screenshot(page, t, "scrolled-up");
  const held = await holdAway(panel);
  expect(held.running).toBe(true);
  expect(held.min, "a jump with no input event after re-attaching stays").toBeGreaterThan(held.client);
  await screenshot(page, t, "held");
  evidence(t, { test: t, held });
});

test("minors-guard-keyboard-home-stays", async () => {
  const t = "minors-guard-keyboard-home-stays";
  const { page, panel } = await streamPastFlip(t);
  // Focus the log's scroller without a pointer (a click would release the guard by itself), so
  // the keys are what releases it.
  const focused = await panel.evaluate((root) => {
    const el = root.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
    el.focus({ preventScroll: true });
    return document.activeElement === el;
  });
  expect(focused, "the scroller holds the keyboard focus").toBe(true);
  await page.keyboard.press("PageUp");
  // The release is the key's own: the guard records why it let go (diagnostics), and it was the
  // keydown, before any scroll the key made could be read as a scroll-up.
  const released = await panel.locator("[data-virtual-turns]").getAttribute("data-flip-guard-release");
  expect(released, "the keydown released the guard").toBe("keydown");
  await page.keyboard.press("Home");
  await sleep(KEY_SCROLL_SETTLE_MS);
  await screenshot(page, t, "after-keys");
  const held = await holdAway(panel);
  expect(held.running).toBe(true);
  // The keys moved the view up by a real distance, and nothing pulled it back down.
  expect(held.first, "PageUp and Home moved the view up").toBeGreaterThan(KEY_MOVED_MIN_PX);
  expect(held.min, "and the guard did not pull it back").toBeGreaterThanOrEqual(held.first - SUBPIXEL_TOLERANCE_PX);
  evidence(t, { test: t, released, focused, held });
});

test("minors-guard-scrollbar-drag-stays", async () => {
  const t = "minors-guard-scrollbar-drag-stays";
  const { page, panel } = await streamPastFlip(t);
  // Press on the scroller's right edge (its scrollbar) and drag up; `pointerdown` reaches the
  // scroller either way. Where the platform scrollbar does not take the drag, the scroll that
  // follows the press is made programmatically, so the guard's release is still what is tested.
  const box = (await panel.locator('[role="log"]').boundingBox())!;
  const x = box.x + box.width - SCROLLBAR_EDGE_PX;
  await page.mouse.move(x, box.y + box.height - SCROLLBAR_EDGE_PX);
  await page.mouse.down();
  await page.mouse.move(x, box.y + SCROLLBAR_EDGE_PX, { steps: 8 });
  await page.mouse.up();
  if ((await scrollState(panel)).fromBottom <= BOTTOM_SLACK_PX) await scrollUpProgrammatically(panel);
  await screenshot(page, t, "dragged");
  const held = await holdAway(panel);
  expect(held.running).toBe(true);
  expect(held.min, "a scrollbar drag is not pulled back").toBeGreaterThan(held.client);
  evidence(t, { test: t, held });
});

// ---------------------------------------------------------------- tab switch

/**
 * A chat in flow (below the virtualization switch) followed at its bottom, then another tab and
 * back: it shows at its bottom from the first frame it has a layout, never animated down from the top.
 */
// `@perf`: it samples every frame's layout for 90 frames, so a loaded parallel lane can paint a
// frame before the list's pin runs (seen 393 px off in the functional lane); it runs in the
// serial perf lane, behind the load gate, like every frame-sampling test.
test("minors-reshow-flow-stays-at-bottom", { tag: PERF_TAG }, async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const t = "minors-reshow-flow-stays-at-bottom";
  const { page, panel, threadId } = await openSeeded(BELOW_SWITCH_TURNS);
  expect(await panel.locator("[data-virtual-turns]").count(), "below the switch the list is in flow").toBe(0);
  await scrollToEnd(page, panel);
  await sleep(FRAME_SETTLE_MS);

  const tabsBefore = await page.getByTestId("dock-tab").count();
  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("dock-tab")).toHaveCount(tabsBefore + 1, { timeout: UI_TIMEOUT_MS });
  await expect(panel).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await sleep(FRAME_SETTLE_MS);

  // Every frame from the click on: how far the shown log is from its bottom, read once the
  // frame's animation callbacks (the list's own pin among them) have run, as it was painted.
  await page.evaluate((id) => {
    const w = window as unknown as { __reshow?: number[] };
    w.__reshow = [];
    let frames = 0;
    const sample = (): void => {
      const root = document.querySelector(`[data-testid="chat-panel"][data-thread-id="${id}"]`);
      const el = root?.querySelector('[role="log"]')?.firstElementChild;
      if (el instanceof HTMLElement && el.isConnected && el.clientHeight > 0)
        w.__reshow!.push(el.scrollHeight - el.clientHeight - el.scrollTop);
      if (++frames < 90) requestAnimationFrame(() => setTimeout(sample, 0));
    };
    requestAnimationFrame(() => setTimeout(sample, 0));
  }, threadId);
  await tabOf(page, threadId).click();
  await sleep(2_000);
  const samples = await page.evaluate(() => (window as unknown as { __reshow: number[] }).__reshow);
  await screenshot(page, t, "reshown");
  evidence(t, { test: t, frames: samples.length, max: Math.max(...samples), first: samples.slice(0, 10) });
  expect(samples.length, "the panel was shown again").toBeGreaterThan(0);
  expect(Math.max(...samples), "at the bottom in every frame since the re-show").toBeLessThanOrEqual(BOTTOM_SLACK_PX);
});

// ---------------------------------------------------------------- M10

test("minors-react-virtual-pinned", async () => {
  const t = "minors-react-virtual-pinned";
  const manifest = JSON.parse(readFileSync(join(repoRoot, "apps/web/package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  expect(manifest.dependencies?.[REACT_VIRTUAL], "no caret, no tilde").toBe(REACT_VIRTUAL_PIN);

  const lock = readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8");
  // `packages:` entries are keyed `'<name>@<version>':` at two spaces of indentation.
  const entries = [...lock.matchAll(/^ {2}'?(@tanstack\/react-virtual)@([^':\s(]+)'?:/gm)].map((m) => m[2]!);
  expect(entries, "exactly one react-virtual in the tree").toEqual([REACT_VIRTUAL_PIN]);
  // The importer's resolved version, for every workspace importer that lists it.
  const resolved = [...lock.matchAll(/'?@tanstack\/react-virtual'?:\n\s+specifier: ([^\n]+)\n\s+version: ([^\n(]+)/g)].map((m) => ({
    specifier: m[1]!.trim(),
    version: m[2]!.trim(),
  }));
  expect(resolved.length).toBeGreaterThanOrEqual(1);
  for (const r of resolved) {
    expect(r.specifier).toBe(REACT_VIRTUAL_PIN);
    expect(r.version).toBe(REACT_VIRTUAL_PIN);
  }
  // The `packages:` and the `snapshots:` section each list the one resolution.
  const coreEntries = [...new Set([...lock.matchAll(/^ {2}'?@tanstack\/virtual-core@([^':\s(]+)'?:/gm)].map((m) => m[1]!))];
  expect(coreEntries, "exactly one virtual-core in the tree").toEqual([VIRTUAL_CORE_RESOLVED]);
  const coreUsers = [...lock.matchAll(/'@tanstack\/virtual-core': ([^\s\n]+)/g)].map((m) => m[1]!);
  expect(coreUsers.length).toBeGreaterThanOrEqual(1);
  for (const v of coreUsers) expect(v, `${VIRTUAL_CORE} as resolved for react-virtual`).toBe(VIRTUAL_CORE_RESOLVED);
  evidence(t, { test: t, virtualCore: { package: VIRTUAL_CORE, resolved: coreEntries, users: coreUsers }, pin: REACT_VIRTUAL_PIN, manifest: manifest.dependencies?.[REACT_VIRTUAL], lockEntries: entries, importers: resolved });
});

// ---------------------------------------------------------------- A-I3: login-shell PATH

/** launchd's PATH for an app started from Finder (what a packaged app inherits). */
const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
/** A dir only the scratch home's login profile puts on PATH. */
const LOGIN_ONLY_DIR = "login-only-bin";
/** The login profiles a zsh, bash or sh login shell reads from the scratch home. */
const LOGIN_PROFILES = [".zprofile", ".bash_profile", ".profile"];
const LOGIN_PATH_LOG = /\[server\] login PATH: (\d+) dirs/;
const DEFAULT_ACCOUNT_ID = "claude-default";

test("login-path-reaches-agent-child", async () => {
  const t = "login-path-reaches-agent-child";
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const home = join(root, "home");
  const marker = join(home, LOGIN_ONLY_DIR);
  mkdirSync(marker, { recursive: true });
  for (const profile of LOGIN_PROFILES) writeFileSync(join(home, profile), `export PATH="$PATH:${marker}"\n`);
  // The app starts with launchd's minimal PATH, as from Finder; ZDOTDIR keeps zsh on the scratch home.
  const launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES_DIR, PATH: LAUNCHD_PATH, ZDOTDIR: home },
    { dataDir, home },
  );
  apps.push(launched);
  const { page } = launched;
  await connected(page);
  const server = await serverPid(page);
  // Premise: the server itself was started with exactly the launchd PATH.
  const startEnv = execFileSync("/bin/ps", ["-Eww", "-o", "command=", "-p", String(server)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  expect(/(?:^| )PATH=(\S*)/.exec(startEnv)?.[1], "the server started with launchd's PATH").toBe(LAUNCHD_PATH);
  await expect.poll(() => LOGIN_PATH_LOG.test(launched.output()), { timeout: CONNECT_TIMEOUT_MS, message: "the login PATH resolved" }).toBe(true);

  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  const projectId = await addProjectRpc(page, repo);
  const created = await rawRpc(page, "CreateThread", { projectId, accountId: DEFAULT_ACCOUNT_ID, agent: "claude", model: "haiku", permissionMode: "auto", title: "login path" });
  expect(created.ok, `CreateThread: ${created.ok ? "" : created.tag}`).toBe(true);
  const threadId = (created as { ok: true; value: { id: string } }).value.id;
  // The adapter's real option code builds the child env (the scripted echo captures it, no spawn).
  const echoed = await echoTurn(page, dataDir, threadId);
  const childPath = echoed.pathDirs ?? [];
  await screenshot(page, t, "echoed");
  expect(childPath, "the claude child's PATH holds the login-shell-only dir").toContain(marker);
  expect(childPath.length, "the child's PATH is more than launchd's four dirs").toBeGreaterThan(LAUNCHD_PATH.split(":").length);
  for (const dir of LAUNCHD_PATH.split(":")) expect(childPath, `launchd's ${dir} is kept`).toContain(dir);
  evidence(t, {
    test: t,
    serverStartPath: LAUNCHD_PATH,
    loginPathDirs: Number(LOGIN_PATH_LOG.exec(launched.output())?.[1]),
    childPathDirCount: childPath.length,
    loginOnlyDirInChildPath: childPath.includes(marker),
    loginOnlyDirIndex: childPath.indexOf(marker),
  });
});

/** Longer than the login-shell lookup's own timeout (login-path.ts SHELL_TIMEOUT_MS, 5 s). */
const SLOW_PROFILE_SLEEP_S = 8;
/** git/binary.ts RETRY_AFTER_MS (30 s) plus slack. */
const RETRY_WAIT_MS = 33_000;
const GIT_RETRY_LOG = /\[server\] git: (?:\d+\.\d+ \(worktrees: \w+; login shell failed or timed out, will retry\)|none \(resolution failed or timed out; will retry\))/;

test("login-path-retries-after-timeout", async () => {
  test.setTimeout(120_000);
  const t = "login-path-retries-after-timeout";
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const home = join(root, "home");
  const marker = join(home, LOGIN_ONLY_DIR);
  mkdirSync(marker, { recursive: true });
  // A login profile slower than the lookup's timeout: the first resolution must fail, not pin a git.
  const slow = `sleep ${SLOW_PROFILE_SLEEP_S}\nexport PATH="$PATH:${marker}"\n`;
  for (const profile of LOGIN_PROFILES) writeFileSync(join(home, profile), slow);
  const launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES_DIR, PATH: LAUNCHD_PATH, ZDOTDIR: home },
    { dataDir, home },
  );
  apps.push(launched);
  const { page } = launched;
  await connected(page);
  await expect.poll(() => GIT_RETRY_LOG.test(launched.output()), { timeout: 20_000, message: "the timed-out lookup is logged as retryable" }).toBe(true);
  expect(LOGIN_PATH_LOG.test(launched.output()), "no login PATH while the shell times out").toBe(false);
  await screenshot(page, t, "timed-out");

  // The profile is fast now; after the backoff, the next git call resolves again.
  for (const profile of LOGIN_PROFILES) writeFileSync(join(home, profile), `export PATH="$PATH:${marker}"\n`);
  await sleep(RETRY_WAIT_MS);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  const projectId = await addProjectRpc(page, repo);
  await expect.poll(() => LOGIN_PATH_LOG.test(launched.output()), { timeout: 20_000, message: "the retry resolved the login PATH" }).toBe(true);
  const created = await rawRpc(page, "CreateThread", { projectId, accountId: DEFAULT_ACCOUNT_ID, agent: "claude", model: "haiku", permissionMode: "auto", title: "login path retry" });
  expect(created.ok).toBe(true);
  const echoed = await echoTurn(page, dataDir, (created as { ok: true; value: { id: string } }).value.id);
  expect(echoed.pathDirs ?? [], "after the retry the child's PATH holds the login-shell-only dir").toContain(marker);
  await screenshot(page, t, "retried");
  evidence(t, {
    test: t,
    profileSleepS: SLOW_PROFILE_SLEEP_S,
    retryableLogged: true,
    loginPathAfterRetry: true,
    loginOnlyDirInChildPath: true,
  });
});

// ---------------------------------------------------------------- B-I1: no native alert or dialog

const CRASH_LOG = "[desktop] uncaught exception (E2E: exiting, no native alert)";
const APP_EXIT_TIMEOUT_MS = 10_000;

test("hidden-mode-blocks-dialogs-and-alerts", async () => {
  const t = "hidden-mode-blocks-dialogs-and-alerts";
  const launched = await launchApp();
  apps.push(launched);
  const { app, page } = launched;
  await connected(page);
  // Every dialog and OS hand-off is the recording no-op, and calling one records it.
  const os = await app.evaluate(({ app: electronApp, dialog, shell }) => {
    const mark = (fn: unknown) => (fn as { __aftermathNoop?: boolean }).__aftermathNoop === true;
    const log = (globalThis as unknown as { __aftermathBlocked?: { api: string }[] }).__aftermathBlocked;
    const before = log?.length ?? -1;
    dialog.showErrorBox("e2e", "recorded, never shown");
    void shell.openExternal("https://example.invalid/");
    return {
      marked: [dialog.showErrorBox, dialog.showMessageBox, dialog.showMessageBoxSync, dialog.showOpenDialog, dialog.showSaveDialog, shell.openExternal, shell.openPath, shell.showItemInFolder, electronApp.focus].every(mark),
      recorded: (log ?? []).slice(before).map((e) => e.api),
      crashHandlers: [process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection")],
    };
  });
  expect(os.marked).toBe(true);
  expect(os.recorded).toEqual(["dialog.showErrorBox", "shell.openExternal"]);
  expect(os.crashHandlers.every((n) => n > 0)).toBe(true);
  await screenshot(page, t, "connected");
  // An uncaught exception in the main: logged and the app exits (Electron's default is a native alert).
  const exited = new Promise<number | null>((resolve) => app.process().once("exit", (code) => resolve(code)));
  await app.evaluate(() => {
    setTimeout(() => {
      throw new Error("e2e: uncaught in main");
    }, 0);
  });
  const code = await Promise.race([exited, sleep(APP_EXIT_TIMEOUT_MS).then(() => "timeout" as const)]);
  expect(code, "the main exited on the uncaught exception").toBe(1);
  expect(launched.output()).toContain(CRASH_LOG);
  evidence(t, { test: t, ...os, uncaughtExitCode: code, crashLogged: true });
});
