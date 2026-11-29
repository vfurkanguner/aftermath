import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { PERF_TAG } from "./helpers/report";
import { panelOf, press, sendIn, tabOf } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { webAssetsDir } from "./helpers/target";
import { seedMediaRepo } from "./helpers/media";
import { FIXTURES_DIR, addProject, makeGitRepo } from "./helpers/project";
import {
  CODE_FIXTURE,
  LONG_FIXTURE,
  LONG_H2,
  LONG_LI,
  LONG_PRE,
  LONG_TABLES,
  POLL_INTERVAL_MS,
  appServerPid,
  assertBudgets,
  clockOffset,
  countLongTasks,
  countRaf,
  cpuProfile,
  deltaRowsOfLastTurn,
  launchPerf,
  launchTimed,
  median,
  medianOf,
  openCdp,
  perfConditions,
  perfEvidence,
  perfReporter,
  rendererDiagnostics,
  sampleProcesses,
  serverDiagnostics,
  serverRssMb,
  serverStartedAt,
  settleHeap,
  startFrameProbe,
  stopFrameProbe,
  toMb,
  wsFrames,
  type FrameReport,
  type HeapSample,
  type RendererDiagnostics,
  type ServerDiagnostics,
} from "./helpers/perf";
import { LONG_THREAD_SEED, onlyProjectId, replyHeading, seedLongThread, seedOpenTurn, turnText } from "./helpers/seed";

/*
 * Every perf test records `<test>.json` with `{ test, env, rounds, metrics }`, asserts sanity
 * (numbers are finite, every instrument actually measured, each scenario did what it claims), and
 * ends with `assertBudgets`: every `e2e/perf/budgets.json` entry of the test is enforced and
 * recorded in `comparison.json` (`node e2e/perf/compare.mjs` prints the same table). Every metric is the median of ≥ 3 clean rounds:
 * screenshots and CPU profiles run in an extra round that is never counted.
 * Windows are hidden (owner's rule): `env.visibilityState` and `env.rafAlive` say what the page saw.
 * Frame-pacing metrics are `null` when no frame ran; `mainBusyPct` (CDP TaskDuration) still holds.
 */

const { screenshot, record, writeReport } = perfReporter;
const WEB_ASSETS_DIR = webAssetsDir();
const MAIN_CHUNK = /^index-.*\.js$/;

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const STREAM_DONE_TIMEOUT_MS = 60_000;
const RECONNECT_TIMEOUT_MS = 30_000;
const IDLE_TEST_TIMEOUT_MS = 180_000;
const STARTUP_TEST_TIMEOUT_MS = 300_000;
const FOUR_STREAMS_TEST_TIMEOUT_MS = 300_000;
const LONG_THREAD_TEST_TIMEOUT_MS = 480_000;
const SOAK_TEST_TIMEOUT_MS = 1_200_000;
const RESPAWN_TEST_TIMEOUT_MS = 300_000;

/** Clean, counted rounds per measurement: the median needs at least 3. */
const ROUNDS = 3;
/**
 * perf-four-streams runs more: its hard typingLatencyP95Ms spread 1.38 (2.6-3.6 ms) over three
 * runs of 3 rounds, and the budget rule gives an unsettled hard metric more rounds (Task 13).
 */
const FOUR_STREAMS_ROUNDS = 5;
const FOUR_PANELS = 4;
const IDLE_CALIBRATION_MS = 3_000;
const IDLE_WINDOW_MS = 10_000;
const SAMPLE_EVERY_MS = 1_000;
const MS_PER_SECOND = 1_000;
const PERCENT = 100;
/** The entry types every frame probe must have attached. */
const OBSERVED_TYPES = ["longtask", "long-animation-frame"];

const STARTUP_FRESH_LAUNCHES = 7;
/** The first fresh launch warms the disk cache and is discarded. */
const STARTUP_DISCARDED = 1;
const STARTUP_SEEDED_LAUNCHES = 3;
const FCP_WAIT_MS = 3_000;

/** Round 0 carries the screenshots and the CPU profile and is not counted. */
const INSTRUMENTED_ROUND = 0;
const SEND_SPREAD_MAX_MS = 1_000;
const TYPE_AFTER_SEND_MS = 1_000;
const TYPE_DELAY_MS = 50;
const TYPED_CHARS = 120;
/** 120 fixed characters typed into panel 1's composer while the four streams run. */
const TYPED_TEXT =
  "The quick brown fox jumps over the lazy dog while four replies stream beside it; typing stays smooth: 0123456789 ok!".padEnd(
    TYPED_CHARS,
    ".",
  );
const MID_STREAM_SHOT_MS = 5_000;

/** Warm opens; the drift is read over the last DRIFT_OPENS of them (final review M2). */
const LONG_THREAD_OPENS = 20;
const DRIFT_OPENS = 10;
/** Launches, each with one cold open of the long thread (final review M1). */
const COLD_OPEN_LAUNCHES = 3;
/** `LAYOUT_SAVE_DEBOUNCE_MS` (500) and a margin: the dock layout is saved before the app closes. */
const LAYOUT_SAVED_MS = 1_500;
/** CDP CPU throttling of the renderer for perf-long-thread's throttled opens (final review I1). */
const THROTTLE_RATE = 4;
const WHEEL_DELTA_Y = -2_500;
const WHEEL_BURST = 40;
const WHEEL_GAP_MS = 50;
/** Bursts of 40 wheels until the top: 500 seeded turns are far taller than 40 × 2 500 px. */
const MAX_WHEEL_BURSTS = 20;
const OPEN_TIMEOUT_MS = 30_000;
/** The idle highlighter preload: 14 languages, one per idle callback (1 s timeout) 250 ms apart, from 2 s after start-up. */
const PRELOAD_TIMEOUT_MS = 30_000;

const SOAK_THREADS = 10;
const SOAK_VISIBLE_PANELS = 4;
const WARMUP = { cycles: 5, switches: 20, turns: 10 } as const;
const PER_THIRD = { cycles: 50, switches: 200, turns: 100 } as const;
const SOAK_THIRDS = 3;
const CODE_TURN_EVERY = 10;
const SOAK_SETTLE_MS = 2_000;
const CLOSE_ALL_MAX_PRESSES = 100;
/**
 * The soak's "long day" segment (final review I2), run once in the warm-up and once per third:
 * three threads seeded past VIRTUALIZE_MIN_TURNS stream at once in three visible panels while a
 * fourth streams as a hidden tab; the hidden tab's stream is released mid-turn and the tab is
 * shown again once its turn ended; every visible thread is scrolled up and back down.
 */
const LONG_DAY_THREADS = 3;
const LONG_DAY_SEED = { turns: 41, replyChars: 1_600, deltaChars: 12, mediaEvery: 10 } as const;
/** Mirror of `apps/web/src/data/use-thread.ts`. */
const STREAM_RELEASE_DELAY_MS = 10_000;
/** The second, shorter concurrent round of each segment (about 3.4 s). */
const SHORT_STREAM_FIXTURE = "stream-long";
/** How often the release watcher reads the renderer's live count. */
const RELEASE_WATCH_EVERY_MS = 200;
const SCROLL_WHEELS = 20;
const SCROLL_DOWN_MAX_BURSTS = 20;
/** Bottom of the log within this many px: `use-stick-to-bottom` treats it as at the bottom. */
const AT_BOTTOM_SLACK_PX = 70;

const RESPAWN_KILL_AFTER_MS = 5_000;
const CATCH_UP_WINDOW_MS = 5_000;
const INTERRUPTED_BY_RESTART = "Interrupted — the app restarted";

/** Review Focus 1: the server is killed this long after a visible text change, inside a 32 ms coalescing window. */
const KILL_AFTER_CHANGE_MS = 20;
/** The kill waits for this many rendered sections, so a good share of the reply is on screen first. */
const KILL_AFTER_SECTIONS = 3;
const VISIBLE_CHANGE_TIMEOUT_MS = 5_000;
const DB_FILE = "aftermath.db";
const HEADING = /^## (.+)$/gm;

/** Review Focus 4: a 5 s debugger pause of the renderer, about 4 s into four streams. */
const STALL_AFTER_MS = 4_000;
const STALL_MS = 5_000;
const PAUSED_EVENT_TIMEOUT_MS = 5_000;
const STALL_SERVER_HEAP_MAX_MB = 32;
const STALL_CATCH_UP_LONG_TASK_MAX_MS = 200;
const STALL_TEST_TIMEOUT_MS = 300_000;

/** Metrics a hidden window may leave `null`: no frame ran, or the window never painted. */
const NULLABLE_METRICS = new Set([
  "idleFrameP50Ms",
  "idleFrameP95Ms",
  "frameP50Ms",
  "frameP95Ms",
  "droppedFramePct",
  "keyToFrameP95Ms",
  "loafMaxBlockingMs",
  "scrollFrameP95Ms",
  "rafCallsPerSec",
  "launchToFcpMs",
]);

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

// ---- launch and layout helpers local to this spec ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function perf(opts: { dataDir?: string } = {}): Promise<Launched> {
  const launched = await launchPerf(opts);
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

async function perfWithProject(): Promise<Launched> {
  const launched = await perf();
  await connected(launched.page);
  await addProject(launched, repo());
  return launched;
}

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

const panelById = (page: Page, panelId: string): Locator =>
  page.locator(`[data-testid="chat-panel"][data-panel-id="${panelId}"]`);
const draftPanels = (page: Page): Locator => page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const assistantIn = (panel: Locator): Locator => panel.getByTestId("message-assistant").last();

async function completedIn(panel: Locator, timeout = UI_TIMEOUT_MS): Promise<void> {
  await expect(panel.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
    timeout,
  });
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout });
}

/**
 * How many turns a panel's thread holds. A virtualized list mounts only a window of turns, so
 * there it is read from the list's own `aria-setsize`; a plain list mounts every turn.
 */
function turnCount(panel: Locator): Promise<number> {
  return panel.evaluate((root) => {
    const item = root.querySelector("[data-virtual-turns] > [aria-setsize]");
    if (item !== null) return Number(item.getAttribute("aria-setsize"));
    return root.querySelectorAll("[data-turn-state]").length;
  });
}

/** Sends in a panel (draft or thread) and returns the thread it shows. */
async function startIn(page: Page, panelId: string, text: string): Promise<string> {
  const panel = panelById(page, panelId);
  await sendIn(panel, text);
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  return (await panel.getAttribute("data-thread-id"))!;
}

/** Sends `echo <x>` in the one visible draft and waits for the reply. */
async function echoThread(page: Page, text: string): Promise<string> {
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const panelId = (await draftPanels(page).getAttribute("data-panel-id"))!;
  const threadId = await startIn(page, panelId, text);
  await expect(assistantIn(panelOf(page, threadId))).toHaveText(`You said: ${text}`, { timeout: UI_TIMEOUT_MS });
  await completedIn(panelOf(page, threadId));
  return threadId;
}

/** Splits the one draft into four side-by-side drafts; their panel ids, left to right. */
async function fourDrafts(page: Page): Promise<string[]> {
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  for (let i = 1; i < FOUR_PANELS; i++) await press(page, "Meta+Backslash");
  await expect(page.getByTestId("dock-group")).toHaveCount(FOUR_PANELS);
  await expect(draftPanels(page)).toHaveCount(FOUR_PANELS);
  return draftPanels(page).evaluateAll((els) =>
    els
      .map((el) => ({ id: el.getAttribute("data-panel-id")!, x: el.getBoundingClientRect().x }))
      .sort((a, b) => a.x - b.x)
      .map((d) => d.id),
  );
}

/** ⌘W until the dock is empty and the watermark shows. */
async function closeAllPanels(page: Page): Promise<void> {
  for (let i = 0; i < CLOSE_ALL_MAX_PRESSES && (await page.getByTestId("dock-tab").count()) > 0; i++) {
    const before = await page.getByTestId("dock-tab").count();
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("dock-tab")).toHaveCount(before - 1, { timeout: UI_TIMEOUT_MS });
  }
  await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
}

/** The `[role=log]` scroller's `scrollTop`, or `null` when the panel has no scrolling log. */
function logScrollTop(panel: Locator): Promise<number | null> {
  return panel.evaluate((root) => {
    const log = root.querySelector('[role="log"]');
    if (log === null) return null;
    for (const el of [log, ...log.querySelectorAll<HTMLElement>("*")]) {
      if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
      if (el.scrollHeight <= el.clientHeight) continue;
      return el.scrollTop;
    }
    return null;
  });
}

/** How far the panel's log is from its bottom, in px (`Infinity` when it has no scrolling log). */
function logGap(panel: Locator): Promise<number> {
  return panel.evaluate((root) => {
    const el = root.querySelector<HTMLElement>(".turn-scroll");
    if (el === null || el.clientHeight === 0) return Number.POSITIVE_INFINITY;
    return el.scrollHeight - el.clientHeight - el.scrollTop;
  });
}

/** Every metric is a finite number, or `null` only where a hidden window can leave it unmeasured. */
function expectSane(metrics: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(metrics)) {
    if (value === null) {
      expect(NULLABLE_METRICS.has(key), `${key} is null`).toBe(true);
      continue;
    }
    if (typeof value === "number") expect(Number.isFinite(value), `${key} is not finite`).toBe(true);
  }
}

/** The probe really observed: both observers attached, and frame pacing is null exactly when no frame ran. */
function expectInstrumented(frame: FrameReport): void {
  expect(frame.observed).toEqual(OBSERVED_TYPES);
  expect(frame.durationMs).toBeGreaterThan(0);
  if (!frame.rafAlive) expect(frame.frameP95Ms).toBeNull();
}

/** Every numeric `FrameReport` field, the median over rounds. */
function frameMedians(reports: readonly FrameReport[]): Record<string, number | null> {
  const keys = Object.keys(reports[0] ?? {}).filter((k) => k !== "rafAlive" && k !== "observed") as (keyof FrameReport)[];
  const out: Record<string, number | null> = {};
  for (const k of keys) out[k] = medianOf(reports, (r) => r[k] as number | null);
  return out;
}

/** Arms an in-page capture `pointerdown` clock: `openMs` starts at the click's own event time. */
function armPointerClock(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as { __perfDownAt?: number; __perfDownArmed?: boolean };
    w.__perfDownAt = undefined;
    if (w.__perfDownArmed === true) return;
    window.addEventListener(
      "pointerdown",
      (e) => {
        w.__perfDownAt = e.timeStamp;
      },
      { capture: true },
    );
    w.__perfDownArmed = true;
  });
}

// ---- tests ----

test("perf-idle", { tag: PERF_TAG }, async () => {
  test.setTimeout(IDLE_TEST_TIMEOUT_MS);
  const launched = await perf();
  const { page, app } = launched;
  await connected(page);
  await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  // Task 1's probes, exercised for real: `--expose-gc` reached the server, the renderer global exists.
  const diag = await serverDiagnostics(page, true);
  expect(diag.gcRan).toBe(true);
  const renderer = await rendererDiagnostics(page);
  expect(typeof renderer.threads.entries).toBe("number");
  const cdp = await openCdp(page);

  // Calibration with nothing on screen.
  const conditions = await perfConditions(page);
  const calibrations: FrameReport[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    await startFrameProbe(page, cdp);
    await sleep(IDLE_CALIBRATION_MS);
    const report = await stopFrameProbe(page);
    expectInstrumented(report);
    calibrations.push(report);
  }

  await addProject(launched, repo());
  const ids = await fourDrafts(page);
  const threads: string[] = [];
  for (let i = 0; i < ids.length; i++) threads.push(await startIn(page, ids[i]!, `echo i${i + 1}`));
  for (let i = 0; i < threads.length; i++) {
    const panel = panelOf(page, threads[i]!);
    await expect(assistantIn(panel)).toHaveText(`You said: echo i${i + 1}`, { timeout: UI_TIMEOUT_MS });
    await completedIn(panel);
    await expect(rowOf(page, threads[i]!)).toHaveAttribute("data-status", "idle", { timeout: UI_TIMEOUT_MS });
  }
  await screenshot(page, "perf-idle", "four-panels");

  const pid = await appServerPid(page);
  type Window = {
    rafCalls: number;
    framesRan: number;
    rafCallsPerSec: number | null;
    longTasks: number;
    series: Awaited<ReturnType<ReturnType<typeof sampleProcesses>["stop"]>>;
  };
  const windows: Window[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const sampler = sampleProcesses(app, pid, SAMPLE_EVERY_MS);
    const [raf, longTasks] = await Promise.all([
      countRaf(page, IDLE_WINDOW_MS),
      countLongTasks(page, IDLE_WINDOW_MS),
    ]);
    const series = await sampler.stop();
    expect(series.samples).toBeGreaterThan(0);
    windows.push({
      rafCalls: raf.calls,
      framesRan: raf.framesRan,
      // Calls are only meaningful when frames ran: a throttled loop is counted once.
      rafCallsPerSec: raf.framesRan > 0 ? raf.calls / (IDLE_WINDOW_MS / MS_PER_SECOND) : null,
      longTasks,
      series,
    });
  }

  const metrics = {
    idleFrameP50Ms: medianOf(calibrations, (c) => c.frameP50Ms),
    idleFrameP95Ms: medianOf(calibrations, (c) => c.frameP95Ms),
    rafCallsPerSec: medianOf(windows, (w) => w.rafCallsPerSec),
    rendererCpuPct: medianOf(windows, (w) => w.series.renderer.cpuPctMedian),
    mainCpuPct: medianOf(windows, (w) => w.series.browser.cpuPctMedian),
    gpuCpuPct: medianOf(windows, (w) => w.series.gpu.cpuPctMedian),
    // The whole-window value: 1 s `ps` samples are quantised to 1 %, the idle budget itself.
    serverCpuPct: medianOf(windows, (w) => w.series.serverCpuPctWindow),
    longTasks: medianOf(windows, (w) => w.longTasks),
    idleMainBusyPct: medianOf(calibrations, (c) => c.mainBusyPct),
  };
  perfEvidence("perf-idle", [{ calibrations }, ...windows], metrics, conditions);
  expect(metrics.serverCpuPct).not.toBeNull();
  expect(metrics.idleMainBusyPct).not.toBeNull();
  expectSane(metrics);
  assertBudgets("perf-idle", metrics);
});

test("perf-startup", { tag: PERF_TAG }, async () => {
  test.setTimeout(STARTUP_TEST_TIMEOUT_MS);
  type LaunchTimes = {
    serverReadyMs: number;
    serverReadyLineMs: number | null;
    fcpMs: number | null;
    connectedMs: number;
  };
  const measure = async (dataDir?: string): Promise<LaunchTimes> => {
    const launched = await launchTimed(dataDir === undefined ? {} : { dataDir });
    apps.push(launched);
    const { page, launchedAt } = launched;
    const connectedAt = (await (
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="server-status"]')?.textContent ?? "";
          return text.startsWith("Connected") ? performance.timeOrigin + performance.now() : false;
        },
        undefined,
        { polling: POLL_INTERVAL_MS, timeout: CONNECT_TIMEOUT_MS },
      )
    ).jsonValue()) as number;
    // A hidden window may never paint: then there is no FCP entry and the metric stays null.
    const fcpAt = await page
      .waitForFunction(
        () => {
          const e = performance.getEntriesByName("first-contentful-paint")[0];
          return e === undefined ? false : e.startTime + performance.timeOrigin;
        },
        undefined,
        { polling: POLL_INTERVAL_MS, timeout: FCP_WAIT_MS },
      )
      .then((h) => h.jsonValue() as Promise<number>)
      .catch(() => null);
    // Page timestamps move onto the test's clock; the server's own stamp already is on it.
    const offset = await clockOffset(page);
    const readyAt = await serverStartedAt(page);
    const lineAt = launched.serverReadyLineAt();
    await launched.app.close();
    return {
      serverReadyMs: readyAt - launchedAt,
      serverReadyLineMs: lineAt === null ? null : lineAt - launchedAt,
      fcpMs: fcpAt === null ? null : fcpAt - offset - launchedAt,
      connectedMs: connectedAt - offset - launchedAt,
    };
  };

  const fresh: LaunchTimes[] = [];
  for (let i = 0; i < STARTUP_FRESH_LAUNCHES; i++) fresh.push(await measure());
  const counted = fresh.slice(STARTUP_DISCARDED);

  // One data dir with a 500-turn thread and an open turn the boot must recover.
  const dataDir = sharedDataDir();
  const seededRepo = repo();
  seedMediaRepo(seededRepo);
  const setup = await perf({ dataDir });
  await connected(setup.page);
  await addProject(setup, seededRepo);
  const conditions = await perfConditions(setup.page);
  await setup.app.close();
  const { threadId, rows } = seedLongThread(dataDir, { projectId: onlyProjectId(dataDir), ...LONG_THREAD_SEED });
  const seeded: LaunchTimes[] = [];
  for (let i = 0; i < STARTUP_SEEDED_LAUNCHES; i++) {
    seedOpenTurn(dataDir, threadId);
    seeded.push(await measure(dataDir));
  }

  const chunks = readdirSync(WEB_ASSETS_DIR).filter((f) => MAIN_CHUNK.test(f));
  expect(chunks.length).toBeGreaterThan(0);
  const mainChunkBytes = chunks.reduce((sum, f) => sum + statSync(join(WEB_ASSETS_DIR, f)).size, 0);
  const metrics = {
    launchToServerReadyMs: medianOf(counted, (t) => t.serverReadyMs),
    launchToFcpMs: medianOf(counted, (t) => t.fcpMs),
    launchToConnectedMs: medianOf(counted, (t) => t.connectedMs),
    launchToConnectedSeededMs: medianOf(seeded, (t) => t.connectedMs),
    mainChunkBytes,
    seededRows: rows,
  };
  perfEvidence("perf-startup", [{ fresh, discarded: STARTUP_DISCARDED, seeded }], metrics, conditions);
  for (const t of [...fresh, ...seeded]) {
    expect(t.serverReadyMs).toBeGreaterThan(0);
    expect(t.connectedMs).toBeGreaterThanOrEqual(t.serverReadyMs);
  }
  expect(metrics.launchToConnectedMs).not.toBeNull();
  expect(metrics.launchToConnectedSeededMs).not.toBeNull();
  expectSane(metrics);
  assertBudgets("perf-startup", metrics);
});

test("perf-four-streams", { tag: PERF_TAG }, async () => {
  test.setTimeout(FOUR_STREAMS_TEST_TIMEOUT_MS);
  const launched = await perfWithProject();
  const { page, app, dataDir } = launched;
  const cdp = await openCdp(page);
  const ws = wsFrames(cdp);
  const ids = await fourDrafts(page);
  const conditions = await perfConditions(page);
  await startFrameProbe(page, cdp);
  await sleep(IDLE_CALIBRATION_MS);
  const idle = await stopFrameProbe(page);
  expectInstrumented(idle);
  const idleFrameMs = idle.frameP50Ms ?? undefined;
  const pid = await appServerPid(page);

  type Round = {
    round: number;
    measured: boolean;
    frame: FrameReport;
    sendSpreadMs: number;
    wsFrames: number;
    wsFramesPerSecPerStream: number;
    rowsPerTurn: number;
    appendP95Ms: number;
    appendRingSamples: number;
    rendererCpuPct: number;
    serverCpuPct: number | null;
    serverRssMaxMb: number;
    rendererHeapAfterMb: number;
  };
  const rounds: Round[] = [];
  let threads: string[] = [];
  // Round 0 carries the mid-stream screenshot and the CPU profile; rounds 1..FOUR_STREAMS_ROUNDS are clean.
  for (let round = INSTRUMENTED_ROUND; round <= FOUR_STREAMS_ROUNDS; round++) {
    const instrumented = round === INSTRUMENTED_ROUND;
    let partial: Omit<Round, "rowsPerTurn" | "appendP95Ms" | "appendRingSamples" | "rendererHeapAfterMb"> | undefined;
    const run = async () => {
      ws.reset();
      await startFrameProbe(page, cdp);
      const sampler = sampleProcesses(app, pid, SAMPLE_EVERY_MS);
      // Every composer is filled before the clock starts: the spread is the four sends, not
      // Playwright filling text into panels whose neighbours already stream.
      for (let n = 0; n < FOUR_PANELS; n++) {
        const input = panelById(page, ids[n]!).getByTestId("composer-input");
        await input.fill(`${LONG_FIXTURE} r${round}p${n + 1}`);
      }
      for (let n = 0; n < FOUR_PANELS; n++) {
        await expect(panelById(page, ids[n]!).getByTestId("composer-send")).toBeEnabled({ timeout: UI_TIMEOUT_MS });
      }
      // The four sends are clicked from inside the page in one task: four Playwright clicks each
      // wait for actionability (scroll, two stable frames, hit test) while the earlier panels
      // already stream, and on a loaded host that once spread them over 8.8 s (Task 13).
      const t0 = Date.now();
      const clicked = await page.evaluate((panelIds) => {
        let n = 0;
        for (const id of panelIds) {
          const send = document.querySelector<HTMLButtonElement>(
            `[data-testid="chat-panel"][data-panel-id="${id}"] [data-testid="composer-send"]`,
          );
          if (send === null || send.disabled) continue;
          send.click();
          n++;
        }
        return n;
      }, ids);
      const sendSpreadMs = Date.now() - t0;
      expect(clicked).toBe(FOUR_PANELS);
      const shot = instrumented
        ? sleep(MID_STREAM_SHOT_MS).then(() => screenshot(page, "perf-four-streams", "mid-stream"))
        : null;
      await sleep(TYPE_AFTER_SEND_MS);
      const input = panelById(page, ids[0]!).getByTestId("composer-input");
      await input.click();
      await input.pressSequentially(TYPED_TEXT, { delay: TYPE_DELAY_MS });
      await press(page, "Meta+KeyA");
      await page.keyboard.press("Backspace");
      await shot;
      await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
      const frame = await stopFrameProbe(page, idleFrameMs === undefined ? {} : { idleFrameMs });
      const series = await sampler.stop();
      const frames = ws.count();
      await expect(input).toHaveValue("");
      partial = {
        round,
        measured: !instrumented,
        frame,
        sendSpreadMs,
        wsFrames: frames,
        wsFramesPerSecPerStream: frames / (frame.durationMs / MS_PER_SECOND) / FOUR_PANELS,
        rendererCpuPct: series.renderer.cpuPctMedian,
        serverCpuPct: series.serverCpuPctWindow,
        serverRssMaxMb: series.server.memMbMax,
      };
    };
    if (instrumented) await cpuProfile(cdp, "four-streams", run);
    else await run();
    expect(partial!.sendSpreadMs).toBeLessThanOrEqual(SEND_SPREAD_MAX_MS);
    // A dead CDP Network listener would read 0 frames and pass any budget.
    expect(partial!.wsFrames).toBeGreaterThan(0);
    expectInstrumented(partial!.frame);
    expect(partial!.frame.keystrokes).toBeGreaterThan(0);
    if (threads.length === 0) {
      threads = await Promise.all(ids.map(async (id) => (await panelById(page, id).getAttribute("data-thread-id"))!));
    }
    for (let n = 0; n < FOUR_PANELS; n++) {
      const reply = assistantIn(panelById(page, ids[n]!));
      await expect(reply).toContainText(`Long ${LONG_FIXTURE} r${round}p${n + 1}:`);
      await expect(reply.locator("h2")).toHaveCount(LONG_H2);
      await expect(reply.locator("pre")).toHaveCount(LONG_PRE);
      await expect(reply.locator("table")).toHaveCount(LONG_TABLES);
    }
    if (instrumented) await screenshot(page, "perf-four-streams", "done");
    const diag = await serverDiagnostics(page, false);
    const rows = threads.map((t) => deltaRowsOfLastTurn(dataDir, t));
    const heap = await settleHeap(cdp);
    rounds.push({
      ...partial!,
      rowsPerTurn: rows.reduce((a, b) => a + b, 0) / rows.length,
      appendP95Ms: diag.appends.p95Ms,
      appendRingSamples: diag.appends.count,
      rendererHeapAfterMb: toMb(heap.usedBytes),
    });
  }
  ws.off();

  const clean = rounds.filter((r) => r.measured);
  expect(clean).toHaveLength(FOUR_STREAMS_ROUNDS);
  const metrics = {
    ...frameMedians(clean.map((r) => r.frame)),
    wsFramesPerSecPerStream: medianOf(clean, (r) => r.wsFramesPerSecPerStream),
    rowsPerTurn: medianOf(clean, (r) => r.rowsPerTurn),
    appendP95Ms: medianOf(clean, (r) => r.appendP95Ms),
    rendererCpuPct: medianOf(clean, (r) => r.rendererCpuPct),
    serverCpuPct: medianOf(clean, (r) => r.serverCpuPct),
    serverRssMaxMb: medianOf(clean, (r) => r.serverRssMaxMb),
    rendererHeapAfterMb: medianOf(clean, (r) => r.rendererHeapAfterMb),
    idleFrameP50Ms: idle.frameP50Ms,
  };
  const notes = {
    measuredRounds: "rounds with measured: true; round 0 ran the screenshot and the CPU profile and is not counted",
    appendP95Ms:
      "the server's ring holds the last 1024 appends (appendRingSamples): a round with more appends is measured over its tail",
  };
  perfEvidence("perf-four-streams", [{ idle, notes }, ...rounds], metrics, conditions);
  expect(clean.every((r) => r.rowsPerTurn > 0)).toBe(true);
  expectSane(metrics);
  assertBudgets("perf-four-streams", metrics);
});

test("perf-long-thread", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_THREAD_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const mediaRepo = repo();
  seedMediaRepo(mediaRepo);
  const first = await perf({ dataDir });
  await connected(first.page);
  await addProject(first, mediaRepo);
  await first.app.close();
  const { threadId, rows } = seedLongThread(dataDir, { projectId: onlyProjectId(dataDir), ...LONG_THREAD_SEED });
  const lastHeading = replyHeading(LONG_THREAD_SEED.turns);

  /**
   * Click → the first frame that shows the last reply inside the log, from the click's own
   * `pointerdown` time. The reply is the last `message-assistant`, headed `Reply 500`, and it
   * must overlap the log's scroll element (its clip rect, not the window). A seeded reply is
   * taller than the log, so at the log's bottom its heading is above the view: the whole message
   * is what is checked. The check runs once per frame, after the frame (a message posted from
   * its rAF), so it never forces a layout while the app is still measuring; the open is stamped
   * with the time the frame it was first seen in ran (final review M3).
   */
  const openOnce = async (page: Page): Promise<number> => {
    await armPointerClock(page);
    const opened = page.evaluate(
      ({ heading, timeoutMs }) =>
        new Promise<number>((resolveOpen, rejectOpen) => {
          const w = window as unknown as { __perfDownAt?: number };
          const startedAt = performance.now();
          const holds = (): boolean => {
            const panel = document.querySelector('[data-testid="chat-panel"]');
            const scroller = panel?.querySelector('[role="log"]')?.firstElementChild;
            if (panel === null || panel === undefined || !scroller) return false;
            const replies = panel.querySelectorAll('[data-testid="message-assistant"]');
            const last = replies[replies.length - 1];
            if (last?.querySelector("h2")?.textContent?.trim() !== heading) return false;
            const r = last.getBoundingClientRect();
            const log = scroller.getBoundingClientRect();
            return r.width > 0 && Math.min(r.bottom, log.bottom) - Math.max(r.top, log.top) > 0;
          };
          const channel = new MessageChannel();
          let frameAt = 0;
          // `performance.now()` in the callback, not its argument: the argument is the frame's
          // vsync time, which precedes a long task that delayed the frame.
          const onFrame = (): void => {
            frameAt = performance.now();
            channel.port2.postMessage(null);
          };
          channel.port1.onmessage = () => {
            const downAt = w.__perfDownAt;
            if (downAt !== undefined && frameAt >= downAt && holds()) {
              channel.port1.close();
              resolveOpen(frameAt - downAt);
              return;
            }
            if (performance.now() - startedAt > timeoutMs) {
              channel.port1.close();
              rejectOpen(new Error("the last reply never showed"));
              return;
            }
            requestAnimationFrame(onFrame);
          };
          requestAnimationFrame(onFrame);
        }),
      { heading: lastHeading, timeoutMs: OPEN_TIMEOUT_MS },
    );
    await rowOf(page, threadId).click();
    return opened;
  };
  const closeIt = async (page: Page) => {
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  };

  // Cold opens: the first open of the thread after a launch (69k-row replay, fold, first render,
  // lazy chunks). One per launch, COLD_OPEN_LAUNCHES launches; the last launch goes on below.
  type Cold = { coldOpenMs: number; viewsHeldBefore: number };
  const colds: Cold[] = [];
  let launched: Launched | undefined;
  for (let i = 0; i < COLD_OPEN_LAUNCHES; i++) {
    launched = await perf({ dataDir });
    await connected(launched.page);
    if ((await launched.page.getByTestId("dock-tab").count()) > 0) await closeAllPanels(launched.page);
    await expect(rowOf(launched.page, threadId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    // Cold means no view of the thread is held yet (a restored panel would have replayed it).
    const viewsHeldBefore = (await rendererDiagnostics(launched.page)).threads.entries;
    const coldOpenMs = await openOnce(launched.page);
    colds.push({ coldOpenMs, viewsHeldBefore });
    await closeIt(launched.page);
    if (i < COLD_OPEN_LAUNCHES - 1) {
      // The empty dock is saved before the app goes, so the next launch restores no panel.
      await sleep(LAYOUT_SAVED_MS);
      await launched.app.close();
    }
  }
  const { page } = launched!;
  const conditions = await perfConditions(page);
  const cdp = await openCdp(page);

  // One profiled open, not counted: the CPU profile of an open with its one-time costs paid.
  await cpuProfile(cdp, "long-thread-open", async () => {
    await openOnce(page);
  });
  await closeIt(page);
  // The idle highlighter preload builds one highlighter per language after start-up.
  // It is a one-time cost of the app, not of a thread, so it must be done before the reference:
  // otherwise its later languages land between the reference and the closes.
  const preload = await rendererDiagnostics(page);
  await expect
    .poll(async () => (await rendererDiagnostics(page)).highlighter.ready, { timeout: PRELOAD_TIMEOUT_MS })
    .toBe(preload.highlighter.languages);
  const reference: HeapSample = await settleHeap(cdp);

  type Open = { openMs: number; openHeapDeltaMb: number; openDomNodes: number; closeHeapDeltaMb: number };
  const opens: Open[] = [];
  for (let i = 0; i < LONG_THREAD_OPENS; i++) {
    const openMs = await openOnce(page);
    const opened = await settleHeap(cdp);
    await closeIt(page);
    const closed = await settleHeap(cdp);
    opens.push({
      openMs,
      openHeapDeltaMb: toMb(opened.usedBytes - reference.usedBytes),
      openDomNodes: opened.nodes,
      closeHeapDeltaMb: toMb(closed.usedBytes - reference.usedBytes),
    });
  }

  // The same open with the renderer's CPU slowed THROTTLE_RATE times (CDP), ROUNDS times: a
  // loaded host. The bottom is pinned at once while the list settles, so an open stays one
  // render however slow the frames are (final review I1).
  const throttled: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE_RATE });
    try {
      throttled.push(await openOnce(page));
    } finally {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    }
    if (round === 0) await screenshot(page, "perf-long-thread", "throttled-open");
    await closeIt(page);
  }

  // Scroll to the very top under the frame probe, ROUNDS times.
  type Scroll = { frame: FrameReport; wheels: number };
  const scrolls: Scroll[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    await openOnce(page);
    const panel = panelOf(page, threadId);
    const box = (await panel.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await startFrameProbe(page, cdp);
    let wheels = 0;
    for (let burst = 0; burst < MAX_WHEEL_BURSTS && (await logScrollTop(panel)) !== 0; burst++) {
      for (let i = 0; i < WHEEL_BURST; i++) {
        await page.mouse.wheel(0, WHEEL_DELTA_Y);
        wheels++;
        await sleep(WHEEL_GAP_MS);
      }
    }
    const frame = await stopFrameProbe(page);
    expectInstrumented(frame);
    await expect.poll(() => logScrollTop(panel), { timeout: UI_TIMEOUT_MS }).toBe(0);
    await expect(panel.getByText(turnText(1), { exact: true })).toBeVisible();
    if (round === 0) await screenshot(page, "perf-long-thread", "top");
    scrolls.push({ frame, wheels });
    await closeIt(page);
  }
  const diag = await serverDiagnostics(page, false);
  const renderer = await rendererDiagnostics(page);

  const closes = opens.map((o) => o.closeHeapDeltaMb);
  const driftFrom = closes.length - 1 - DRIFT_OPENS;
  const metrics = {
    coldOpenMs: medianOf(colds, (c) => c.coldOpenMs),
    openMs: medianOf(opens, (o) => o.openMs),
    throttledOpenMs: median(throttled),
    openHeapDeltaMb: medianOf(opens, (o) => o.openHeapDeltaMb),
    openDomNodes: medianOf(opens, (o) => o.openDomNodes),
    closeHeapDeltaMb: medianOf(opens, (o) => o.closeHeapDeltaMb),
    // Retention that grows per open, apart from one-time costs: the last close minus the close
    // DRIFT_OPENS opens earlier (the first opens still warm the JIT up; T12 / final review M2).
    closeHeapDriftMb: closes.at(-1)! - closes[driftFrom]!,
    scrollLongTasks50: medianOf(scrolls, (s) => s.frame.longTasks50),
    scrollFrameP95Ms: medianOf(scrolls, (s) => s.frame.frameP95Ms),
    scrollMainBusyPct: medianOf(scrolls, (s) => s.frame.mainBusyPct),
    replayMsP95: diag.replays.timing.p95Ms,
    replayPageMsMax: diag.replays.pages.maxMs,
    replayEvents: diag.replays.lastEvents,
    grantMountsAfterClose: renderer.grants.mounted,
    seededRows: rows,
    wheels: medianOf(scrolls, (s) => s.wheels),
  };
  perfEvidence(
    "perf-long-thread",
    [
      { colds },
      { reference, opens, closeHeapDeltaSeriesMb: closes },
      { throttleRate: THROTTLE_RATE, throttledOpenMs: throttled },
      ...scrolls,
      { replays: diag.replays },
    ],
    metrics,
    conditions,
  );
  // Every cold open was cold: no view of the thread was held before its click.
  expect(colds.every((c) => c.viewsHeldBefore === 0)).toBe(true);
  expect(throttled).toHaveLength(ROUNDS);
  // The opens did replay, and through the server's timed path. The LAST replay is the resume of
  // a kept view after its last folded seq, which is empty when nothing was written since, so
  // "last replay had events" is not an invariant. The seeded history arriving in full is shown
  // by turn 1 being on screen above. What holds for every replay is that compaction never adds:
  // events out <= rows in.
  expect(diag.replays.timing.count).toBeGreaterThan(0);
  expect(diag.replays.pages.count).toBeGreaterThan(0);
  expect(diag.replays.lastEvents).toBeLessThanOrEqual(diag.replays.lastRows);
  expectSane(metrics);
  assertBudgets("perf-long-thread", metrics);
});

test("perf-soak", { tag: PERF_TAG }, async () => {
  test.setTimeout(SOAK_TEST_TIMEOUT_MS);
  // The long-day threads are seeded (the app closed), then the app is launched for the soak.
  const dataDir = sharedDataDir();
  const setup = await perf({ dataDir });
  await connected(setup.page);
  await addProject(setup, repo());
  await setup.app.close();
  const projectId = onlyProjectId(dataDir);
  const long = Array.from(
    { length: LONG_DAY_THREADS },
    () => seedLongThread(dataDir, { projectId, ...LONG_DAY_SEED }).threadId,
  );
  const launched = await perf({ dataDir });
  const { page } = launched;
  await connected(page);
  const cdp = await openCdp(page);
  const conditions = await perfConditions(page);
  if ((await page.getByTestId("dock-tab").count()) > 0) await closeAllPanels(page);

  const threads: string[] = [];
  for (let i = 0; i < SOAK_THREADS; i++) {
    await page.getByTestId("new-chat").click();
    threads.push(await echoThread(page, `echo s${i}`));
  }
  /** The thread that streams as a hidden tab during the long day. */
  const hiddenThread = threads[SOAK_VISIBLE_PANELS]!;

  const ensurePanel = async () => {
    if ((await page.getByTestId("dock-tab").count()) === 0) {
      await rowOf(page, threads[0]!).click();
      await expect(panelOf(page, threads[0]!)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    }
  };

  /** Even: ⌘T, type `x`, ⌘W. Odd: ⌘-click a closed thread's row (a new group), then ⌘W. */
  const cycles = async (n: number) => {
    // Every created thread is still open as a tab; the odd cycles need closed rows to ⌘-click.
    await closeAllPanels(page);
    await ensurePanel();
    for (let i = 0; i < n; i++) {
      const tabs = await page.getByTestId("dock-tab").count();
      if (i % 2 === 0) {
        await press(page, "Meta+KeyT");
        await expect(page.getByTestId("dock-tab")).toHaveCount(tabs + 1, { timeout: UI_TIMEOUT_MS });
        const input = draftPanels(page).getByTestId("composer-input");
        await input.click();
        await page.keyboard.type("x");
        await expect(input).toHaveValue("x");
      } else {
        let closed: string | undefined;
        for (const t of threads) if ((await rowOf(page, t).getAttribute("data-open")) === "false") closed ??= t;
        expect(closed, "a closed thread to ⌘-click").toBeDefined();
        await rowOf(page, closed!).click({ modifiers: ["Meta"] });
        await expect(panelOf(page, closed!)).toBeVisible({ timeout: UI_TIMEOUT_MS });
      }
      await press(page, "Meta+KeyW");
      await expect(page.getByTestId("dock-tab")).toHaveCount(tabs, { timeout: UI_TIMEOUT_MS });
    }
  };

  /** Plain clicks round-robin: tabs accumulate in one group and stay hidden. */
  const switches = async (n: number) => {
    await ensurePanel();
    for (let i = 0; i < n; i++) {
      const t = threads[i % SOAK_THREADS]!;
      await rowOf(page, t).click();
      await expect(tabOf(page, t)).toHaveAttribute("data-active", "true", { timeout: UI_TIMEOUT_MS });
    }
  };

  /** Round-robin over four visible panels, each turn idle before the next. */
  let turnNo = 0;
  const turns = async (n: number) => {
    await closeAllPanels(page);
    await rowOf(page, threads[0]!).click();
    for (let i = 1; i < SOAK_VISIBLE_PANELS; i++) await rowOf(page, threads[i]!).click({ modifiers: ["Meta"] });
    await expect(page.getByTestId("dock-group")).toHaveCount(SOAK_VISIBLE_PANELS, { timeout: UI_TIMEOUT_MS });
    for (let i = 0; i < n; i++) {
      turnNo++;
      const t = threads[i % SOAK_VISIBLE_PANELS]!;
      const panel = panelOf(page, t);
      const before = await turnCount(panel);
      const code = turnNo % CODE_TURN_EVERY === 0;
      const text = code ? `${CODE_FIXTURE} n${turnNo}` : `echo n${turnNo}`;
      await sendIn(panel, text);
      await expect.poll(() => turnCount(panel), { timeout: UI_TIMEOUT_MS }).toBe(before + 1);
      await completedIn(panel);
      if (!code) await expect(assistantIn(panel)).toHaveText(`You said: ${text}`);
      await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle", { timeout: UI_TIMEOUT_MS });
    }
  };

  /** Wheels the panel's log up, then back down until it follows the bottom again. */
  const scrollUpAndBack = async (panel: Locator) => {
    const box = (await panel.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < SCROLL_WHEELS; i++) {
      await page.mouse.wheel(0, WHEEL_DELTA_Y);
      await sleep(WHEEL_GAP_MS);
    }
    const up = await logGap(panel);
    for (let burst = 0; burst < SCROLL_DOWN_MAX_BURSTS && (await logGap(panel)) > AT_BOTTOM_SLACK_PX; burst++) {
      for (let i = 0; i < WHEEL_BURST / 4; i++) {
        await page.mouse.wheel(0, -WHEEL_DELTA_Y);
        await sleep(WHEEL_GAP_MS);
      }
    }
    await expect.poll(() => logGap(panel), { timeout: UI_TIMEOUT_MS }).toBeLessThanOrEqual(AT_BOTTOM_SLACK_PX);
    return up;
  };

  /** Sends `text(n)` in every one of `panels` from inside the page, in one task; all three then stream. */
  const sendAll = async (panels: readonly string[], text: (n: number) => string) => {
    // A panel just opened may not have replayed its log yet (turnCount 0): every long thread holds
    // at least its seeded turns, so the count is read only once they are on screen.
    for (const t of panels) {
      await expect
        .poll(() => turnCount(panelOf(page, t)), { timeout: UI_TIMEOUT_MS })
        .toBeGreaterThanOrEqual(LONG_DAY_SEED.turns);
    }
    const before = await Promise.all(panels.map((t) => turnCount(panelOf(page, t))));
    for (let n = 0; n < panels.length; n++) await panelOf(page, panels[n]!).getByTestId("composer-input").fill(text(n));
    for (const t of panels) await expect(panelOf(page, t).getByTestId("composer-send")).toBeEnabled({ timeout: UI_TIMEOUT_MS });
    const clicked = await page.evaluate((ids) => {
      let n = 0;
      for (const id of ids) {
        const send = document.querySelector<HTMLButtonElement>(
          `[data-testid="chat-panel"][data-thread-id="${id}"] [data-testid="composer-send"]`,
        );
        if (send === null || send.disabled) continue;
        send.click();
        n++;
      }
      return n;
    }, panels);
    expect(clicked).toBe(panels.length);
    for (let n = 0; n < panels.length; n++) {
      await expect.poll(() => turnCount(panelOf(page, panels[n]!)), { timeout: UI_TIMEOUT_MS }).toBe(before[n]! + 1);
    }
  };

  /** One long-day segment (see `LONG_DAY_THREADS`). */
  let segment = 0;
  type LongDay = { segment: number; releasedWhileRunning: boolean; liveAtRelease: number; scrolledUpPx: number[] };
  const longDays: LongDay[] = [];
  const longDay = async () => {
    segment++;
    await closeAllPanels(page);
    // The hidden stream: a tab in the first long thread's group, sent while shown, then hidden.
    await rowOf(page, long[0]!).click();
    await expect(panelOf(page, long[0]!)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    await rowOf(page, hiddenThread).click();
    await expect(tabOf(page, hiddenThread)).toHaveAttribute("data-active", "true", { timeout: UI_TIMEOUT_MS });
    const hiddenPanel = panelOf(page, hiddenThread);
    const hiddenBefore = await turnCount(hiddenPanel);
    const hiddenPrompt = `${LONG_FIXTURE} h${segment}`;
    await sendIn(hiddenPanel, hiddenPrompt);
    await expect.poll(() => turnCount(hiddenPanel), { timeout: UI_TIMEOUT_MS }).toBe(hiddenBefore + 1);
    await tabOf(page, long[0]!).click();
    await expect(panelOf(page, hiddenThread)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
    const hiddenAt = Date.now();
    for (let i = 1; i < LONG_DAY_THREADS; i++) await rowOf(page, long[i]!).click({ modifiers: ["Meta"] });
    await expect(page.getByTestId("dock-group")).toHaveCount(LONG_DAY_THREADS, { timeout: UI_TIMEOUT_MS });

    // Watches, beside everything below, for the hidden tab's stream release: the renderer's live
    // count drops to the visible panels. Released while its turn still ran is the case asserted.
    const released = (async () => {
      while (Date.now() < hiddenAt + STREAM_DONE_TIMEOUT_MS) {
        const seen = await page.evaluate((h) => {
          const diag = (window as unknown as { __aftermathDiag: () => { threads: { live: number } } }).__aftermathDiag();
          const status = document
            .querySelector(`[data-testid="thread-row"][data-thread-id="${h}"]`)
            ?.getAttribute("data-status");
          return { live: diag.threads.live, running: status !== "idle" };
        }, hiddenThread);
        if (seen.live <= LONG_DAY_THREADS) return { releasedWhileRunning: seen.running, liveAtRelease: seen.live };
        await sleep(RELEASE_WATCH_EVERY_MS);
      }
      return { releasedWhileRunning: false, liveAtRelease: -1 };
    })();

    // Three visible streams at once (code fences, tables), the first log scrolled up and back
    // down while they run; then a shorter round; then every log scrolled up and back down.
    await sendAll(long, (n) => `${LONG_FIXTURE} d${segment}p${n + 1}`);
    const scrolledUpPx = [await scrollUpAndBack(panelOf(page, long[0]!))];
    for (const t of long) await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle", { timeout: STREAM_DONE_TIMEOUT_MS });
    for (let n = 0; n < LONG_DAY_THREADS; n++) {
      const reply = assistantIn(panelOf(page, long[n]!));
      await expect(reply).toContainText(`Long ${LONG_FIXTURE} d${segment}p${n + 1}:`);
      await expect(reply.locator("pre")).toHaveCount(LONG_PRE);
    }
    await sendAll(long, (n) => `${SHORT_STREAM_FIXTURE} d${segment}p${n + 1}`);
    for (const t of long) await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle", { timeout: STREAM_DONE_TIMEOUT_MS });
    for (const t of long) scrolledUpPx.push(await scrollUpAndBack(panelOf(page, t)));

    // The hidden tab: released mid-turn, then shown once its turn ended, complete.
    const release = await released;
    expect(Date.now()).toBeGreaterThanOrEqual(hiddenAt + STREAM_RELEASE_DELAY_MS);
    await expect(rowOf(page, hiddenThread)).toHaveAttribute("data-status", "idle", { timeout: STREAM_DONE_TIMEOUT_MS });
    await tabOf(page, hiddenThread).click();
    const reshown = assistantIn(panelOf(page, hiddenThread));
    await expect(reshown).toContainText(`Long ${hiddenPrompt}:`, { timeout: UI_TIMEOUT_MS });
    await expect(reshown.locator("h2")).toHaveCount(LONG_H2, { timeout: UI_TIMEOUT_MS });
    await expect(reshown.locator("pre")).toHaveCount(LONG_PRE);
    await expect(reshown.locator("table")).toHaveCount(LONG_TABLES);
    if (segment === 1) await screenshot(page, "perf-soak", "long-day-reshown");
    await tabOf(page, long[0]!).click();
    longDays.push({ segment, ...release, scrolledUpPx });
  };

  /** The state both leak snapshots are taken in: every panel closed, every turn idle, settled. */
  const quiesce = async () => {
    await closeAllPanels(page);
    for (const t of [...threads, ...long]) await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle");
    await sleep(SOAK_SETTLE_MS);
  };

  type Snapshot = {
    panels: number;
    heap: HeapSample;
    renderer: RendererDiagnostics;
    server: ServerDiagnostics;
    serverRssPsMb: number | null;
  };
  const snapshot = async (): Promise<Snapshot> => {
    const panels = await page.getByTestId("dock-tab").count();
    const heap = await settleHeap(cdp);
    const renderer = await rendererDiagnostics(page);
    const server = await serverDiagnostics(page, true);
    expect(server.gcRan).toBe(true);
    return { panels, heap, renderer, server, serverRssPsMb: serverRssMb(await appServerPid(page)) };
  };

  await cycles(WARMUP.cycles);
  await switches(WARMUP.switches);
  await longDay();
  await turns(WARMUP.turns);
  await quiesce();
  const reference = await snapshot();
  // The thirds' snapshots keep their 4 panels open: consistent with each other, for the slope.
  const thirds: Snapshot[] = [];
  for (let third = 0; third < SOAK_THIRDS; third++) {
    await cycles(PER_THIRD.cycles);
    await switches(PER_THIRD.switches);
    await longDay();
    await turns(PER_THIRD.turns);
    thirds.push(await snapshot());
  }
  await quiesce();
  const final = await snapshot();
  await screenshot(page, "perf-soak", "end");
  expect(reference.panels).toBe(0);
  expect(final.panels).toBe(0);

  const ref = reference;
  const growthPct = (now: number, was: number) => (was === 0 ? 0 : ((now - was) / was) * PERCENT);
  const metrics = {
    heapGrowthPct: growthPct(final.heap.usedBytes, ref.heap.usedBytes),
    heapGrowthMb: toMb(final.heap.usedBytes - ref.heap.usedBytes),
    domNodesGrowthPct: growthPct(final.heap.nodes, ref.heap.nodes),
    listenersGrowth: final.heap.jsEventListeners - ref.heap.jsEventListeners,
    listenersBaseline: ref.heap.jsEventListeners,
    serverHeapGrowthMb: toMb(final.server.memory.heapUsed - ref.server.memory.heapUsed),
    serverHeapBaselineMb: toMb(ref.server.memory.heapUsed),
    serverRssGrowthMb: toMb(final.server.memory.rss - ref.server.memory.rss),
    serverHubEntries: final.server.hub.entries,
    serverHubSubscribers: final.server.hub.subscribers,
    serverStatuses: final.server.hub.statuses,
    serverTurns: final.server.turns,
    serverApprovalsPending: final.server.approvals.pending,
    serverApprovalsOpenTurns: final.server.approvals.openTurns,
    serverUploads: final.server.uploads,
    rendererThreadEntries: final.renderer.threads.entries,
    rendererLiveThreads: final.renderer.threads.live,
    rendererProjectHeads: final.renderer.projectHeads,
    rendererGrantMounts: final.renderer.grants.mounted,
    rendererKeptText: final.renderer.composer.keptText,
    rendererTraySlots: final.renderer.composer.traySlots,
    rendererObjectUrls: final.renderer.composer.objectUrls,
    rendererClaimedThreads: final.renderer.dock.claimedThreads,
    rendererConnectionRegistrationsGrowth:
      final.renderer.connection.registrations - ref.renderer.connection.registrations,
    rendererIdleViewBytes: final.renderer.threads.idleBytes,
    rendererHiddenViewBytes: final.renderer.threads.hiddenBytes,
    rendererMediaPathBytes: final.renderer.mediaPaths.bytes,
    longDaySegments: longDays.length,
    thirds: thirds.map((s) => ({
      panels: s.panels,
      heapUsedMb: toMb(s.heap.usedBytes),
      domNodes: s.heap.nodes,
      listeners: s.heap.jsEventListeners,
      serverHeapUsedMb: toMb(s.server.memory.heapUsed),
      serverRssMb: toMb(s.server.memory.rss),
    })),
  };
  perfEvidence("perf-soak", [{ reference, thirds, final, longDays }], metrics, conditions);
  expect(turnNo).toBe(WARMUP.turns + SOAK_THIRDS * PER_THIRD.turns);
  // Every long day ran, and in each the hidden tab's stream was released while its turn still ran.
  expect(longDays).toHaveLength(1 + SOAK_THIRDS);
  expect(longDays.every((d) => d.releasedWhileRunning && d.liveAtRelease === LONG_DAY_THREADS)).toBe(true);
  // The long threads crossed VIRTUALIZE_MIN_TURNS from the start, so every scroll above was virtualized.
  expect(longDays.every((d) => d.scrolledUpPx.every((px) => px > AT_BOTTOM_SLACK_PX))).toBe(true);
  expectSane(metrics);
  assertBudgets("perf-soak", metrics);
});

test("perf-respawn-under-load", { tag: PERF_TAG }, async () => {
  test.setTimeout(RESPAWN_TEST_TIMEOUT_MS);
  type Round = {
    reconnectMs: number;
    bannerVisibleMs: number;
    catchUp: FrameReport;
    perPanel: { interrupted: number; duplicatedBlocks: number }[];
  };
  const rounds: Round[] = [];
  let conditions: Awaited<ReturnType<typeof perfConditions>> | undefined;
  for (let round = 1; round <= ROUNDS; round++) {
    const launched = await perfWithProject();
    const { page } = launched;
    const cdp = await openCdp(page);
    conditions ??= await perfConditions(page);
    const ids = await fourDrafts(page);
    const pid = await appServerPid(page);
    const t0 = Date.now();
    for (let n = 0; n < FOUR_PANELS; n++) await sendIn(panelById(page, ids[n]!), `${LONG_FIXTURE} k${n + 1}`);
    const threads: string[] = [];
    for (const id of ids) {
      await expect(panelById(page, id)).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
      threads.push((await panelById(page, id).getAttribute("data-thread-id"))!);
    }
    await sleep(Math.max(0, t0 + RESPAWN_KILL_AFTER_MS - Date.now()));
    if (round === 1) await screenshot(page, "perf-respawn-under-load", "streaming");

    // The probe is installed (buffered) before the kill, so the catch-up's first task is observed.
    await startFrameProbe(page, cdp, { buffered: true });
    // Watches the banner in the page (a timer, not rAF: it works in a hidden window).
    const banner = page.evaluate(
      ({ every, timeout }) =>
        new Promise<{ shownPerf: number; gonePerf: number; goneAt: number }>((resolveWatch, rejectWatch) => {
          let shownPerf: number | null = null;
          const started = performance.now();
          const timer = setInterval(() => {
            const el = document.querySelector<HTMLElement>('[data-testid="connection-banner"]');
            const visible = el !== null && el.offsetParent !== null;
            if (visible && shownPerf === null) shownPerf = performance.now();
            if (!visible && shownPerf !== null) {
              clearInterval(timer);
              const gonePerf = performance.now();
              resolveWatch({ shownPerf, gonePerf, goneAt: performance.timeOrigin + gonePerf });
            }
            if (performance.now() - started > timeout) {
              clearInterval(timer);
              rejectWatch(new Error("connection banner did not show and hide"));
            }
          }, every);
        }),
      { every: POLL_INTERVAL_MS, timeout: RECONNECT_TIMEOUT_MS },
    );
    const offset = await clockOffset(page);
    const killedAt = Date.now();
    process.kill(pid);
    const { shownPerf, gonePerf, goneAt } = await banner;
    await sleep(CATCH_UP_WINDOW_MS);
    // From the disconnect (banner shown) through reconnect and 5 s of catch-up.
    const catchUp = await stopFrameProbe(page, { since: shownPerf });
    expectInstrumented(catchUp);

    const perPanel: Round["perPanel"] = [];
    for (const t of threads) {
      const panel = panelOf(page, t);
      await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle", { timeout: RECONNECT_TIMEOUT_MS });
      await expect(panel.getByTestId("turn-interrupted")).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
      await expect(panel.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART);
      const duplicatedBlocks = await panel.getByTestId("message-assistant").evaluateAll((messages) =>
        messages.reduce((sum, m) => {
          const texts = [...m.querySelectorAll("h2")].map((h) => h.textContent?.trim() ?? "");
          return sum + texts.length - new Set(texts).size;
        }, 0),
      );
      perPanel.push({ interrupted: 1, duplicatedBlocks });
    }
    if (round === 1) await screenshot(page, "perf-respawn-under-load", "recovered");
    for (const t of threads) await sendIn(panelOf(page, t), "echo after");
    for (const t of threads) {
      const panel = panelOf(page, t);
      await expect(assistantIn(panel)).toHaveText("You said: echo after", { timeout: UI_TIMEOUT_MS });
      await completedIn(panel);
    }
    if (round === 1) await screenshot(page, "perf-respawn-under-load", "after");
    const goneOnTestClock = goneAt - offset;
    rounds.push({
      reconnectMs: goneOnTestClock - killedAt,
      bannerVisibleMs: gonePerf - shownPerf,
      catchUp,
      perPanel,
    });
    await launched.app.close();
  }

  const metrics = {
    reconnectMs: medianOf(rounds, (r) => r.reconnectMs),
    catchUpLongTaskMaxMs: medianOf(rounds, (r) => r.catchUp.longTaskMaxMs),
    catchUpLongTasks100: medianOf(rounds, (r) => r.catchUp.longTasks100),
    catchUpMainBusyPct: medianOf(rounds, (r) => r.catchUp.mainBusyPct),
    // Any duplicate in any round counts: the budget is 0.
    duplicatedBlocks: rounds.reduce((s, r) => s + r.perPanel.reduce((p, q) => p + q.duplicatedBlocks, 0), 0),
  };
  perfEvidence("perf-respawn-under-load", rounds, metrics, conditions!);
  for (const r of rounds) expect(r.reconnectMs).toBeGreaterThan(0);
  expectSane(metrics);
  assertBudgets("perf-respawn-under-load", metrics);
});

// ---- Review Focus tests (Task 13) ----

/** The persisted `text-delta` text of the thread's last turn, its row types in seq order, and every seq of the thread. */
function persistedOf(dataDir: string, threadId: string): { text: string; types: string[]; seqs: number[] } {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const turn = db
      .prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'turn-started' ORDER BY seq DESC LIMIT 1")
      .get(threadId) as { t: string } | undefined;
    if (turn === undefined) return { text: "", types: [], seqs: [] };
    const rows = db
      .prepare("SELECT type, body FROM messages WHERE thread_id = ? AND turn_id = ? ORDER BY seq")
      .all(threadId, turn.t) as { type: string; body: string }[];
    const seqs = db.prepare("SELECT seq FROM messages WHERE thread_id = ? ORDER BY seq").all(threadId) as {
      seq: number;
    }[];
    return {
      text: rows
        .filter((r) => r.type === "text-delta")
        .map((r) => String((JSON.parse(r.body) as { text: unknown }).text))
        .join(""),
      types: rows.map((r) => r.type),
      seqs: seqs.map((r) => Number(r.seq)),
    };
  } finally {
    db.close();
  }
}

/** The scripted agent's reply for `prompt`: the fixture's text steps with `{{prompt}}` filled. */
function fixtureReply(fixture: string, prompt: string): string {
  const parsed = JSON.parse(readFileSync(join(FIXTURES_DIR, `${fixture}.json`), "utf8")) as {
    steps: { type: string; text?: string }[];
  };
  return parsed.steps
    .filter((s) => s.type === "text")
    .map((s) => s.text!.replaceAll("{{prompt}}", prompt))
    .join("");
}

const headingsOf = (markdown: string): string[] => [...markdown.matchAll(HEADING)].map((m) => m[1]!.trim());
const renderedHeadings = (reply: Locator): Promise<string[]> =>
  reply.locator("h2").evaluateAll((hs) => hs.map((h) => h.textContent?.trim() ?? ""));

test("respawn-inside-window", async () => {
  test.setTimeout(RESPAWN_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const launched = await perf({ dataDir });
  const { page } = launched;
  await connected(page);
  await addProject(launched, repo());
  const pid = await appServerPid(page);
  const prompt = `${LONG_FIXTURE} w`;
  const expected = fixtureReply(LONG_FIXTURE, prompt);
  // The headings are the fixture's own: what the persisted text and the screen are checked against.
  expect(headingsOf(expected)).toHaveLength(LONG_H2);

  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const threadId = await startIn(page, (await draftPanels(page).getAttribute("data-panel-id"))!, prompt);
  const panel = panelOf(page, threadId);
  await expect(page.getByTestId("turn-running")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect
    .poll(() => assistantIn(panel).locator("h2").count(), { timeout: STREAM_DONE_TIMEOUT_MS })
    .toBeGreaterThanOrEqual(KILL_AFTER_SECTIONS);

  // A MutationObserver on the streaming reply resolves KILL_AFTER_CHANGE_MS after the next visible
  // change; the kill follows at once, so it lands inside the coalescing window that change opened.
  const sinceChangeMs = await page.evaluate(
    ({ id, delay, timeout }) =>
      new Promise<number>((resolveChange, rejectChange) => {
        const panelEl = document.querySelector(`[data-testid="chat-panel"][data-thread-id="${id}"]`);
        const replies = panelEl?.querySelectorAll('[data-testid="message-assistant"]');
        const reply = replies?.[replies.length - 1];
        if (reply === undefined) return rejectChange(new Error("no streaming reply"));
        const giveUp = setTimeout(() => {
          observer.disconnect();
          rejectChange(new Error("the reply did not change"));
        }, timeout);
        const observer = new MutationObserver(() => {
          observer.disconnect();
          clearTimeout(giveUp);
          const changedAt = performance.now();
          setTimeout(() => resolveChange(performance.now() - changedAt), delay);
        });
        observer.observe(reply, { childList: true, subtree: true, characterData: true });
      }),
    { id: threadId, delay: KILL_AFTER_CHANGE_MS, timeout: VISIBLE_CHANGE_TIMEOUT_MS },
  );
  process.kill(pid, "SIGKILL");
  const killedAt = Date.now();

  // The restart's own marker is the gate: it exists only once the new server recovered the turn
  // and the client resumed (a banner check alone could pass before the disconnect is noticed).
  await expect(panel.getByTestId("turn-interrupted")).toHaveCount(1, { timeout: RECONNECT_TIMEOUT_MS });
  await expect(panel.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART);
  await expect(page.getByTestId("connection-banner")).toBeHidden({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: RECONNECT_TIMEOUT_MS });
  await expect(rowOf(page, threadId)).toHaveAttribute("data-status", "idle", { timeout: RECONNECT_TIMEOUT_MS });
  const reply = assistantIn(panel);
  expect(await appServerPid(page)).not.toBe(pid);
  const reconnectedMs = Date.now() - killedAt;

  // Absolute: the persisted text is exactly the start of the fixture's reply.
  const persisted = persistedOf(dataDir, threadId);
  expect(persisted.text.length).toBeGreaterThan(0);
  expect(persisted.text.length).toBeLessThan(expected.length);
  expect(expected.startsWith(persisted.text)).toBe(true);
  expect(persisted.seqs).toEqual(persisted.seqs.map((_, i) => i + 1));
  expect(persisted.types.filter((t) => t === "turn-interrupted")).toHaveLength(1);
  expect(persisted.types.at(-1)).toBe("turn-interrupted");

  // The screen after reconnect holds exactly the persisted sections, each once, in order.
  const persistedHeadings = headingsOf(persisted.text);
  expect(persistedHeadings.length).toBeGreaterThanOrEqual(KILL_AFTER_SECTIONS);
  expect(new Set(persistedHeadings).size).toBe(persistedHeadings.length);
  const shown = await renderedHeadings(reply);
  expect(shown).toEqual(persistedHeadings);
  // The persisted tail is on screen: its last plain word, partial or whole.
  const tailWord = persisted.text.trim().split(/\s+/).filter((w) => /^[A-Za-z]+$/.test(w)).at(-1);
  expect(tailWord).toBeDefined();
  const reconnectedText = await reply.innerText();
  expect(reconnectedText).toContain(tailWord!);
  await screenshot(page, "respawn-inside-window", "reconnected");

  // A restarted app renders from the persisted rows alone: the reconnected view must equal it.
  await launched.app.close();
  const fresh = await perf({ dataDir });
  await connected(fresh.page);
  if ((await panelOf(fresh.page, threadId).count()) === 0) await rowOf(fresh.page, threadId).click();
  const freshReply = assistantIn(panelOf(fresh.page, threadId));
  await expect(panelOf(fresh.page, threadId).getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART, {
    timeout: UI_TIMEOUT_MS,
  });
  await expect(freshReply).toHaveText(reconnectedText, { useInnerText: true, timeout: UI_TIMEOUT_MS });
  expect(await renderedHeadings(freshReply)).toEqual(persistedHeadings);
  await screenshot(fresh.page, "respawn-inside-window", "relaunched");

  perfReporter.evidence("respawn-inside-window", {
    test: "respawn-inside-window",
    fixture: LONG_FIXTURE,
    killSignal: "SIGKILL",
    killAfterChangeMs: KILL_AFTER_CHANGE_MS,
    measuredChangeToTimerMs: sinceChangeMs,
    reconnectedMs,
    persistedChars: persisted.text.length,
    fixtureChars: expected.length,
    persistedIsPrefix: true,
    threadSeqsGapless: true,
    persistedSections: persistedHeadings.length,
    renderedSections: shown.length,
    repeatedSections: 0,
    reconnectedInnerTextChars: reconnectedText.length,
    relaunchedEqualsReconnected: true,
  });
});

test("stall-and-catch-up", { tag: PERF_TAG }, async () => {
  test.setTimeout(STALL_TEST_TIMEOUT_MS);
  const launched = await perfWithProject();
  const { page } = launched;
  const cdp = await openCdp(page);
  const ids = await fourDrafts(page);
  for (let n = 0; n < FOUR_PANELS; n++) {
    await panelById(page, ids[n]!).getByTestId("composer-input").fill(`${LONG_FIXTURE} s${n + 1}`);
  }
  const t0 = Date.now();
  for (let n = 0; n < FOUR_PANELS; n++) await panelById(page, ids[n]!).getByTestId("composer-send").click();
  const threads: string[] = [];
  for (const id of ids) {
    await expect(panelById(page, id)).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
    threads.push((await panelById(page, id).getAttribute("data-thread-id"))!);
  }
  await sleep(Math.max(0, t0 + STALL_AFTER_MS - Date.now()));
  await expect(page.getByTestId("turn-running")).toHaveCount(FOUR_PANELS);

  const before = await serverDiagnostics(page, true);
  const offset = await clockOffset(page);
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const serverPidNow = await appServerPid(page);
  await startFrameProbe(page, cdp);

  // Freeze the renderer's JS for STALL_MS while the four streams keep coming.
  const paused = new Promise<void>((resolvePaused, rejectPaused) => {
    const timer = setTimeout(() => rejectPaused(new Error("Debugger.paused never fired")), PAUSED_EVENT_TIMEOUT_MS);
    cdp.once("Debugger.paused", () => {
      clearTimeout(timer);
      resolvePaused();
    });
  });
  await cdp.send("Debugger.enable");
  await cdp.send("Debugger.pause");
  await paused;
  const pausedAt = Date.now();
  await sleep(STALL_MS);
  const serverRssPausedMb = serverRssMb(serverPidNow);
  await cdp.send("Debugger.resume");
  const resumedAt = Date.now();
  await cdp.send("Debugger.disable");
  const after = await serverDiagnostics(page, true);
  await screenshot(page, "stall-and-catch-up", "resumed");
  await sleep(CATCH_UP_WINDOW_MS);
  // Only tasks that started after the resume: the paused task itself holds the 5 s pause.
  const catchUp = await stopFrameProbe(page, { since: resumedAt + offset - timeOrigin });
  expectInstrumented(catchUp);
  // The window really opens at the resume: a `since` on the wrong clock would shrink it to nothing.
  expect(catchUp.durationMs).toBeGreaterThanOrEqual(CATCH_UP_WINDOW_MS);
  expect(catchUp.frames).toBeGreaterThan(0);

  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
  for (let n = 0; n < FOUR_PANELS; n++) {
    const panel = panelOf(page, threads[n]!);
    await completedIn(panel);
    const reply = assistantIn(panel);
    await expect(reply).toContainText(`Long ${LONG_FIXTURE} s${n + 1}:`);
    await expect(reply.locator("h2")).toHaveCount(LONG_H2);
    await expect(reply.locator("pre")).toHaveCount(LONG_PRE);
    await expect(reply.locator("table")).toHaveCount(LONG_TABLES);
    await expect(reply.locator("li")).toHaveCount(LONG_LI);
  }
  await screenshot(page, "stall-and-catch-up", "done");

  const serverHeapGrowthMb = toMb(after.memory.heapUsed - before.memory.heapUsed);
  perfReporter.evidence("stall-and-catch-up", {
    test: "stall-and-catch-up",
    fixture: LONG_FIXTURE,
    panels: FOUR_PANELS,
    stallAfterMs: pausedAt - t0,
    stallMs: resumedAt - pausedAt,
    serverHeapBeforeMb: toMb(before.memory.heapUsed),
    serverHeapAfterMb: toMb(after.memory.heapUsed),
    serverHeapGrowthMb,
    serverHeapMaxMb: STALL_SERVER_HEAP_MAX_MB,
    serverRssBeforeMb: toMb(before.memory.rss),
    serverRssPausedMb,
    serverRssAfterMb: toMb(after.memory.rss),
    catchUpWindowMs: catchUp.durationMs,
    catchUpFrames: catchUp.frames,
    catchUpLongTaskMaxMs: catchUp.longTaskMaxMs,
    catchUpLongTasks50: catchUp.longTasks50,
    catchUpLongTasks100: catchUp.longTasks100,
    catchUpMainBusyPct: catchUp.mainBusyPct,
    catchUpLongTaskBudgetMs: STALL_CATCH_UP_LONG_TASK_MAX_MS,
    completedReplies: FOUR_PANELS,
  });
  expect(serverHeapGrowthMb).toBeLessThanOrEqual(STALL_SERVER_HEAP_MAX_MB);
  expect(catchUp.longTaskMaxMs).toBeLessThanOrEqual(STALL_CATCH_UP_LONG_TASK_MAX_MS);
});
