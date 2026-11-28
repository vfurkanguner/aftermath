import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { panelOf, press, sendIn } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { seedMediaRepo } from "./helpers/media";
import { launchPerf } from "./helpers/perf";
import { addProject, makeGitRepo } from "./helpers/project";
import { artifactDirOf, createReporter } from "./helpers/report";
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
/** The anchor's content offset may move by at most this much when the skipped turn renders. */
const ANCHOR_MOVE_MAX_PX = 0;
/** A rendered finished turn keeps its height to within this after a trip out of view and back. */
const KEPT_HEIGHT_TOLERANCE_PX = 0;
/** The page-side sampling bound while following the switch. */
const BOTTOM_SLACK_PX = 4;

/** The budgets of the three switch metrics (the names are the brief's). */
const VIRTUALIZE_SWITCH_LONG_TASK_MAX_MS = 200;
const VIRTUALIZE_SWITCH_SCROLL_JUMP_PX = 4;
const VIRTUALIZE_SWITCH_RUNNING_REMOUNTS = 0;

const REACT_VIRTUAL = "@tanstack/react-virtual";
const REACT_VIRTUAL_PIN = "3.14.28";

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

/** `checkVisibility({ contentVisibilityAuto: true })` of turn `n`'s `[data-turn-state]`: false means skipped. */
const renders = (panel: Locator, n: number): Promise<boolean> =>
  turnWrapper(panel, n).evaluate((w) => {
    const turn = w.querySelector("[data-turn-state]");
    if (!(turn instanceof HTMLElement)) throw new Error("no turn element");
    return turn.checkVisibility({ contentVisibilityAuto: true });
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
  maxBottomMovePx: number;
  runningRemounts: number;
  finishedRemounts: number;
  runningSeen: boolean;
  textShrinks: number;
  finalTextLength: number;
  samples: number;
};

const SWITCH_WINDOW_MS = 500;

/** Installs the page-side recorder (the probe lives in `window`, never in the app). */
async function installSwitchProbe(page: Page, bottomTurnIndex: number): Promise<void> {
  await page.evaluate(
    ({ window: windowMs, bottomIndex }) => {
      type Probe = Record<string, number | boolean | null>;
      type Tracked = { switchedAt: number | null; tasks: { start: number; dur: number }[]; probe: Probe };
      const w = window as unknown as { __switch: Tracked & { read: () => Probe; stop: () => void } };
      const log = document.querySelector('[role="log"]')!.firstElementChild as HTMLElement;
      const bottomNode = document.querySelector(`[data-turn-key][data-index="${bottomIndex}"]`);
      const bottomRef = new WeakRef(bottomNode!);
      let runningRef: WeakRef<Element> | null = null;
      const state: Tracked = {
        switchedAt: null,
        tasks: [],
        probe: { runningRemounts: 0, finishedRemounts: 0, runningSeen: false, textShrinks: 0, finalTextLength: 0, samples: 0, maxBottomMovePx: 0 },
      };
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) state.tasks.push({ start: e.startTime, dur: e.duration });
      }).observe({ type: "longtask", buffered: false });
      let lastFromBottom: number | null = null;
      let lastTextLength = 0;
      let alive = true;
      const frame = (): void => {
        if (!alive) return;
        const now = performance.now();
        const list = document.querySelector("[data-virtual-turns]");
        if (list !== null && state.switchedAt === null) state.switchedAt = now;
        // Where the pinned bottom is, from the log's own geometry.
        const fromBottom = log.scrollHeight - log.clientHeight - log.scrollTop;
        if (state.switchedAt !== null && now - state.switchedAt <= windowMs && lastFromBottom !== null)
          state.probe.maxBottomMovePx = Math.max(state.probe.maxBottomMovePx as number, Math.abs(fromBottom - lastFromBottom));
        lastFromBottom = fromBottom;
        // The running turn: the same wrapper from its first sighting on.
        const running = document.querySelector('[data-turn-key] [data-turn-state="running"]')?.closest("[data-turn-key]") ?? null;
        if (running !== null) {
          state.probe.runningSeen = true;
          if (runningRef === null) runningRef = new WeakRef(running);
          else if (runningRef.deref() !== running) {
            state.probe.runningRemounts = (state.probe.runningRemounts as number) + 1;
            runningRef = new WeakRef(running);
          }
          const len = (running.textContent ?? "").length;
          if (len < lastTextLength) state.probe.textShrinks = (state.probe.textShrinks as number) + 1;
          lastTextLength = len;
          state.probe.finalTextLength = len;
        }
        // The last finished turn before the send is still mounted, as the very same node.
        const current = document.querySelector(`[data-turn-key][data-index="${bottomIndex}"]`);
        if (current !== null && bottomRef.deref() !== current) {
          state.probe.finishedRemounts = (state.probe.finishedRemounts as number) + 1;
        }
        state.probe.samples = (state.probe.samples as number) + 1;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      w.__switch = {
        ...state,
        stop: () => {
          alive = false;
        },
        read: () => {
          const at = state.switchedAt;
          const inWindow = at === null ? [] : state.tasks.filter((t) => t.start + t.dur >= at - 100 && t.start <= at + windowMs);
          return {
            ...state.probe,
            switchedAt: at,
            longTaskMaxMs: inWindow.length === 0 ? 0 : Math.max(...inWindow.map((t) => t.dur)),
            longTasksInWindow: inWindow.length,
          };
        },
      } as never;
    },
    { window: SWITCH_WINDOW_MS, bottomIndex: bottomTurnIndex },
  );
}

test("minors-virtualize-switch-no-hitch", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
  const t = "minors-virtualize-switch-no-hitch";
  const { page, panel } = await openSeeded(JUST_BELOW_SWITCH_TURNS);
  await scrollToEnd(page, panel);
  expect(await panel.locator("[data-virtual-turns]").count(), "39 turns are still in flow").toBe(0);
  await screenshot(page, t, "pinned-39-turns");

  await installSwitchProbe(page, JUST_BELOW_SWITCH_TURNS - 1);
  await sendIn(panel, `${STREAM_FIXTURE} s`);
  await expect(panel.locator("[data-virtual-turns]")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, t, "switched-to-virtual");
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
  await nextFrames(page, 5);
  await screenshot(page, t, "stream-finished");

  const probe = await page.evaluate(() => (window as unknown as { __switch: { read: () => unknown; stop: () => void } }).__switch.read());
  await page.evaluate(() => (window as unknown as { __switch: { stop: () => void } }).__switch.stop());
  const p = probe as SwitchProbe;
  expect(p.switchedAt, "the switch frame was seen").not.toBeNull();
  expect(p.runningSeen).toBe(true);
  expect(p.textShrinks, "the stream's text only grows").toBe(0);
  expect((await scrollState(panel)).fromBottom).toBeLessThanOrEqual(BOTTOM_SLACK_PX);

  // Seq continuity: the persisted deltas of the last turn are contiguous.
  const metrics = {
    VIRTUALIZE_SWITCH_LONG_TASK_MAX_MS: p.longTaskMaxMs,
    VIRTUALIZE_SWITCH_SCROLL_JUMP_PX: p.maxBottomMovePx,
    VIRTUALIZE_SWITCH_RUNNING_REMOUNTS: p.runningRemounts,
    VIRTUALIZE_SWITCH_FINISHED_REMOUNTS: p.finishedRemounts,
  };
  const budgets = {
    VIRTUALIZE_SWITCH_LONG_TASK_MAX_MS,
    VIRTUALIZE_SWITCH_SCROLL_JUMP_PX,
    VIRTUALIZE_SWITCH_RUNNING_REMOUNTS,
    VIRTUALIZE_SWITCH_FINISHED_REMOUNTS: 0,
  };
  writePerf(t, metrics, budgets);
  evidence(t, { test: t, probe: p, metrics, budgets });
  for (const [name, value] of Object.entries(metrics))
    expect.soft(value, `${name} = ${value}`).toBeLessThanOrEqual(budgets[name as keyof typeof budgets]);
});

/** Merges this test's metrics into `artifacts/phase-8/perf.json`. */
function writePerf(test: string, values: Record<string, number>, budgets: Record<string, number>): void {
  const file = join(artifactDirOf(PHASE), "perf.json");
  mkdirSync(dirname(file), { recursive: true });
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  before[test] = {
    recordedAt: new Date().toISOString(),
    metrics: Object.fromEntries(
      Object.entries(budgets).map(([k, budget]) => [k, { value: values[k], budget, ok: (values[k] ?? Infinity) <= budget }]),
    ),
  };
  writeFileSync(file, JSON.stringify(before, null, 2) + "\n");
}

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
  evidence(t, { test: t, pin: REACT_VIRTUAL_PIN, manifest: manifest.dependencies?.[REACT_VIRTUAL], lockEntries: entries, importers: resolved });
});
