import { readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { panelOf, press, sendIn, tabOf } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { seedMediaRepo } from "./helpers/media";
import { addProject, makeGitRepo } from "./helpers/project";
import {
  CODE_FIXTURE,
  LONG_FIXTURE,
  LONG_H2,
  LONG_PRE,
  LONG_TABLES,
  POLL_INTERVAL_MS,
  appServerPid,
  countLongTasks,
  countRaf,
  cpuProfile,
  deltaRowsOfLastTurn,
  launchPerf,
  launchTimed,
  medianOf,
  openCdp,
  pageNow,
  perfConditions,
  perfEvidence,
  perfReporter,
  rendererDiagnostics,
  sampleProcesses,
  serverDiagnostics,
  serverRssMb,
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
 * Measurement mode (Task 2): every test records `<test>.json` with `{ test, env, rounds, metrics }`
 * and asserts only sanity: numbers are finite and each scenario did what it claims. Budgets are
 * enforced from Task 13 on (`e2e/perf/budgets.json`; `node e2e/perf/compare.mjs` informs).
 * Windows are hidden (owner's rule): `env.visibilityState` and `env.rafAlive` say what the page saw.
 * Frame-pacing metrics are `null` when rAF did not run; `mainBusyPct` (CDP TaskDuration) still holds.
 */

const { screenshot, record, writeReport } = perfReporter;
const here = dirname(fileURLToPath(import.meta.url));
const WEB_ASSETS_DIR = resolve(here, "../apps/web/dist/assets");
const MAIN_CHUNK = /^index-.*\.js$/;

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const STREAM_DONE_TIMEOUT_MS = 60_000;
const RECONNECT_TIMEOUT_MS = 30_000;
const IDLE_TEST_TIMEOUT_MS = 120_000;
const STARTUP_TEST_TIMEOUT_MS = 300_000;
const FOUR_STREAMS_TEST_TIMEOUT_MS = 300_000;
const LONG_THREAD_TEST_TIMEOUT_MS = 300_000;
const SOAK_TEST_TIMEOUT_MS = 600_000;
const RESPAWN_TEST_TIMEOUT_MS = 180_000;

const FOUR_PANELS = 4;
const IDLE_CALIBRATION_MS = 3_000;
const IDLE_WINDOW_MS = 10_000;
const SAMPLE_EVERY_MS = 1_000;
const MS_PER_SECOND = 1_000;
const PERCENT = 100;

const STARTUP_FRESH_LAUNCHES = 7;
/** The first fresh launch warms the disk cache and is discarded. */
const STARTUP_DISCARDED = 1;
const STARTUP_SEEDED_LAUNCHES = 3;
const FCP_WAIT_MS = 3_000;

const STREAM_ROUNDS = 3;
const PROFILED_ROUND = 2;
const SEND_SPREAD_MAX_MS = 1_000;
const TYPE_AFTER_SEND_MS = 1_000;
const TYPE_DELAY_MS = 50;
/** 120 fixed characters typed into panel 1's composer while the four streams run. */
const TYPED_TEXT = "The quick brown fox jumps over the lazy dog while four replies stream beside it; typing stays smooth: 0123456789 ok!".padEnd(
  120,
  ".",
);
const MID_STREAM_SHOT_MS = 5_000;

const LONG_THREAD_OPENS = 5;
const WHEEL_DELTA_Y = -2_500;
const WHEEL_BURST = 40;
const WHEEL_GAP_MS = 50;
/** Bursts of 40 wheels until the top: 500 seeded turns are far taller than 40 × 2 500 px. */
const MAX_WHEEL_BURSTS = 20;
const OPEN_TIMEOUT_MS = 30_000;

const SOAK_THREADS = 10;
const SOAK_VISIBLE_PANELS = 4;
const WARMUP = { cycles: 5, switches: 20, turns: 10 } as const;
const PER_THIRD = { cycles: 50, switches: 200, turns: 100 } as const;
const SOAK_THIRDS = 3;
const CODE_TURN_EVERY = 10;
const SOAK_SETTLE_MS = 2_000;
const CLOSE_ALL_MAX_PRESSES = 100;

const RESPAWN_KILL_AFTER_MS = 5_000;
const CATCH_UP_WINDOW_MS = 5_000;
const INTERRUPTED_BY_RESTART = "Interrupted — the app restarted";

/** Metrics a hidden window may leave `null` (no rAF, no paint timing, or a log line Playwright consumed). */
const NULLABLE_METRICS = new Set([
  "idleFrameP50Ms",
  "idleFrameP95Ms",
  "frameP50Ms",
  "frameP95Ms",
  "droppedFramePct",
  "keyToFrameP95Ms",
  "typingLatencyP95Ms",
  "typingLatencyMaxMs",
  "scrollFrameP95Ms",
  "launchToFcpMs",
  "launchToServerReadyMs",
  "mainBusyMs",
  "mainBusyPct",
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

/** Every metric is a finite number, or `null` where a hidden window can leave it unmeasured. */
function expectSane(metrics: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(metrics)) {
    if (value === null) {
      expect(NULLABLE_METRICS.has(key), `${key} is null`).toBe(true);
      continue;
    }
    if (typeof value === "number") expect(Number.isFinite(value), `${key} is not finite`).toBe(true);
  }
}

/** Every numeric `FrameReport` field, the median over rounds. */
function frameMedians(reports: readonly FrameReport[]): Record<string, number | null> {
  const keys = Object.keys(reports[0] ?? {}).filter((k) => k !== "rafAlive") as (keyof FrameReport)[];
  const out: Record<string, number | null> = {};
  for (const k of keys) out[k] = medianOf(reports, (r) => r[k] as number | null);
  return out;
}

// ---- tests ----

test("perf-idle", async () => {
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
  await startFrameProbe(page, cdp);
  await sleep(IDLE_CALIBRATION_MS);
  const calibration = await stopFrameProbe(page);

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
  const sampler = sampleProcesses(app, pid, SAMPLE_EVERY_MS);
  const [rafCalls, longTasks] = await Promise.all([
    countRaf(page, IDLE_WINDOW_MS),
    countLongTasks(page, IDLE_WINDOW_MS),
  ]);
  const series = await sampler.stop();

  const metrics = {
    idleFrameP50Ms: calibration.frameP50Ms,
    idleFrameP95Ms: calibration.frameP95Ms,
    rafCallsPerSec: rafCalls / (IDLE_WINDOW_MS / MS_PER_SECOND),
    rendererCpuPct: series.renderer.cpuPctMedian,
    mainCpuPct: series.browser.cpuPctMedian,
    gpuCpuPct: series.gpu.cpuPctMedian,
    serverCpuPct: series.server.cpuPctMedian,
    longTasks,
    idleMainBusyPct: calibration.mainBusyPct,
  };
  perfEvidence("perf-idle", [{ calibration, rafCalls, longTasks, series }], metrics, conditions);
  expect(series.samples).toBeGreaterThan(0);
  expectSane(metrics);
});

test("perf-startup", async () => {
  test.setTimeout(STARTUP_TEST_TIMEOUT_MS);
  type LaunchTimes = { serverReadyMs: number | null; fcpMs: number | null; connectedMs: number };
  const measure = async (dataDir?: string): Promise<LaunchTimes> => {
    const launched = await launchTimed(dataDir === undefined ? {} : { dataDir });
    apps.push(launched);
    const { page, t0 } = launched;
    const connectedAt = await (
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="server-status"]')?.textContent ?? "";
          return text.startsWith("Connected") ? performance.timeOrigin + performance.now() : false;
        },
        undefined,
        { polling: POLL_INTERVAL_MS, timeout: CONNECT_TIMEOUT_MS },
      )
    ).jsonValue();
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
    const readyAt = launched.serverReadyAt();
    await launched.app.close();
    return {
      serverReadyMs: readyAt === null ? null : readyAt - t0,
      fcpMs: fcpAt === null ? null : fcpAt - t0,
      connectedMs: (connectedAt as number) - t0,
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
  const pick = (xs: LaunchTimes[], f: (t: LaunchTimes) => number | null) => medianOf(xs, f);
  const metrics = {
    launchToServerReadyMs: pick(counted, (t) => t.serverReadyMs),
    launchToFcpMs: pick(counted, (t) => t.fcpMs),
    launchToConnectedMs: pick(counted, (t) => t.connectedMs),
    launchToConnectedSeededMs: pick(seeded, (t) => t.connectedMs),
    mainChunkBytes,
    seededRows: rows,
  };
  perfEvidence(
    "perf-startup",
    [{ fresh, discarded: STARTUP_DISCARDED, seeded, serverReadySeen: counted.filter((t) => t.serverReadyMs !== null).length }],
    metrics,
    conditions,
  );
  expect(metrics.launchToConnectedMs).not.toBeNull();
  expect(metrics.launchToConnectedSeededMs).not.toBeNull();
  expectSane(metrics);
});

test("perf-four-streams", async () => {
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
  const idleFrameMs = idle.frameP50Ms ?? undefined;
  const pid = await appServerPid(page);

  type Round = {
    frame: FrameReport;
    sendSpreadMs: number;
    wsFramesPerSecPerStream: number;
    rowsPerTurn: number;
    appendP95Ms: number;
    rendererCpuPct: number;
    serverCpuPct: number;
    serverRssMaxMb: number;
    rendererHeapAfterMb: number;
  };
  const rounds: Round[] = [];
  let threads: string[] = [];
  for (let round = 1; round <= STREAM_ROUNDS; round++) {
    let partial: Omit<Round, "rowsPerTurn" | "appendP95Ms" | "rendererHeapAfterMb"> | undefined;
    const run = async () => {
      await startFrameProbe(page, cdp);
      ws.reset();
      const sampler = sampleProcesses(app, pid, SAMPLE_EVERY_MS);
      const t0 = Date.now();
      for (let n = 0; n < FOUR_PANELS; n++) {
        await sendIn(panelById(page, ids[n]!), `${LONG_FIXTURE} r${round}p${n + 1}`);
      }
      const sendSpreadMs = Date.now() - t0;
      const shot = round === 1 ? sleep(MID_STREAM_SHOT_MS).then(() => screenshot(page, "perf-four-streams", "mid-stream")) : null;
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
        frame,
        sendSpreadMs,
        wsFramesPerSecPerStream: frames / (frame.durationMs / MS_PER_SECOND) / FOUR_PANELS,
        rendererCpuPct: series.renderer.cpuPctMedian,
        serverCpuPct: series.server.cpuPctMedian,
        serverRssMaxMb: series.server.memMbMax,
      };
    };
    if (round === PROFILED_ROUND) await cpuProfile(cdp, "four-streams", run);
    else await run();
    expect(partial!.sendSpreadMs).toBeLessThanOrEqual(SEND_SPREAD_MAX_MS);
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
    const diag = await serverDiagnostics(page, false);
    const rows = threads.map((t) => deltaRowsOfLastTurn(dataDir, t));
    const heap = await settleHeap(cdp);
    rounds.push({
      ...partial!,
      rowsPerTurn: rows.reduce((a, b) => a + b, 0) / rows.length,
      appendP95Ms: diag.appends.p95Ms,
      rendererHeapAfterMb: toMb(heap.usedBytes),
    });
  }
  await screenshot(page, "perf-four-streams", "done");

  const metrics = {
    ...frameMedians(rounds.map((r) => r.frame)),
    wsFramesPerSecPerStream: medianOf(rounds, (r) => r.wsFramesPerSecPerStream),
    rowsPerTurn: medianOf(rounds, (r) => r.rowsPerTurn),
    appendP95Ms: medianOf(rounds, (r) => r.appendP95Ms),
    rendererCpuPct: medianOf(rounds, (r) => r.rendererCpuPct),
    serverCpuPct: medianOf(rounds, (r) => r.serverCpuPct),
    serverRssMaxMb: medianOf(rounds, (r) => r.serverRssMaxMb),
    rendererHeapAfterMb: medianOf(rounds, (r) => r.rendererHeapAfterMb),
    idleFrameP50Ms: idle.frameP50Ms,
  };
  perfEvidence("perf-four-streams", [{ idle }, ...rounds], metrics, conditions);
  expect(rounds.every((r) => r.frame.keystrokes > 0)).toBe(true);
  expect(rounds.every((r) => r.rowsPerTurn > 0)).toBe(true);
  expectSane(metrics);
});

test("perf-long-thread", async () => {
  test.setTimeout(LONG_THREAD_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const mediaRepo = repo();
  seedMediaRepo(mediaRepo);
  const first = await perf({ dataDir });
  await connected(first.page);
  await addProject(first, mediaRepo);
  await first.app.close();
  const { threadId, rows } = seedLongThread(dataDir, { projectId: onlyProjectId(dataDir), ...LONG_THREAD_SEED });

  const { page } = await perf({ dataDir });
  await connected(page);
  const conditions = await perfConditions(page);
  const cdp = await openCdp(page);
  if ((await page.getByTestId("dock-tab").count()) > 0) await closeAllPanels(page);
  await expect(rowOf(page, threadId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const reference: HeapSample = await settleHeap(cdp);

  const lastHeading = replyHeading(LONG_THREAD_SEED.turns);
  const openOnce = async (): Promise<number> => {
    const t0 = await pageNow(page);
    await rowOf(page, threadId).click();
    const seenAt = await (
      await page.waitForFunction(
        (heading) => {
          const hs = document.querySelectorAll('[data-testid="chat-panel"] [data-testid="message-assistant"] h2');
          const last = hs[hs.length - 1];
          if (last === undefined || last.textContent?.trim() !== heading) return false;
          const r = last.getBoundingClientRect();
          const inView = r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
          return inView ? performance.timeOrigin + performance.now() : false;
        },
        lastHeading,
        { polling: POLL_INTERVAL_MS, timeout: OPEN_TIMEOUT_MS },
      )
    ).jsonValue();
    return (seenAt as number) - t0;
  };

  type Open = { openMs: number; openHeapDeltaMb: number; openDomNodes: number; closeHeapDeltaMb: number };
  const opens: Open[] = [];
  for (let i = 0; i < LONG_THREAD_OPENS; i++) {
    let openMs = 0;
    if (i === 0) {
      await cpuProfile(cdp, "long-thread-open", async () => {
        openMs = await openOnce();
      });
    } else {
      openMs = await openOnce();
    }
    const opened = await settleHeap(cdp);
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
    const closed = await settleHeap(cdp);
    opens.push({
      openMs,
      openHeapDeltaMb: toMb(opened.usedBytes - reference.usedBytes),
      openDomNodes: opened.nodes,
      closeHeapDeltaMb: toMb(closed.usedBytes - reference.usedBytes),
    });
  }

  // Scroll to the very top under the frame probe.
  await openOnce();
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
  const scroll = await stopFrameProbe(page);
  await expect.poll(() => logScrollTop(panel), { timeout: UI_TIMEOUT_MS }).toBe(0);
  await expect(panel.getByText(turnText(1), { exact: true })).toBeVisible();
  await screenshot(page, "perf-long-thread", "top");
  const diag = await serverDiagnostics(page, false);
  await press(page, "Meta+KeyW");
  await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const renderer = await rendererDiagnostics(page);

  const metrics = {
    openMs: medianOf(opens, (o) => o.openMs),
    openHeapDeltaMb: medianOf(opens, (o) => o.openHeapDeltaMb),
    openDomNodes: medianOf(opens, (o) => o.openDomNodes),
    closeHeapDeltaMb: medianOf(opens, (o) => o.closeHeapDeltaMb),
    scrollLongTasks50: scroll.longTasks50,
    scrollFrameP95Ms: scroll.frameP95Ms,
    scrollMainBusyPct: scroll.mainBusyPct,
    replayMsP95: diag.replays.timing.p95Ms,
    replayEvents: diag.replays.lastEvents,
    grantMountsAfterClose: renderer.grants.mounted,
    seededRows: rows,
    wheels,
  };
  perfEvidence("perf-long-thread", [{ reference, opens, scroll, replays: diag.replays }], metrics, conditions);
  expect(diag.replays.lastEvents).toBeGreaterThan(0);
  expectSane(metrics);
});

test("perf-soak", async () => {
  test.setTimeout(SOAK_TEST_TIMEOUT_MS);
  const launched = await perfWithProject();
  const { page } = launched;
  const cdp = await openCdp(page);
  const conditions = await perfConditions(page);

  const threads: string[] = [];
  for (let i = 0; i < SOAK_THREADS; i++) {
    if (i > 0) await page.getByTestId("new-chat").click();
    threads.push(await echoThread(page, `echo s${i}`));
  }

  const ensurePanel = async () => {
    if ((await page.getByTestId("dock-tab").count()) === 0) {
      await rowOf(page, threads[0]!).click();
      await expect(panelOf(page, threads[0]!)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    }
  };

  /** Even: ⌘T, type `x`, ⌘W. Odd: ⌘-click a closed thread's row (a new group), then ⌘W. */
  const cycles = async (n: number) => {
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
      const before = await panel.locator("[data-turn-state]").count();
      const code = turnNo % CODE_TURN_EVERY === 0;
      const text = code ? `${CODE_FIXTURE} n${turnNo}` : `echo n${turnNo}`;
      await sendIn(panel, text);
      await expect(panel.locator("[data-turn-state]")).toHaveCount(before + 1, { timeout: UI_TIMEOUT_MS });
      await completedIn(panel);
      if (!code) await expect(assistantIn(panel)).toHaveText(`You said: ${text}`);
      await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle", { timeout: UI_TIMEOUT_MS });
    }
  };

  type Snapshot = {
    heap: HeapSample;
    renderer: RendererDiagnostics;
    server: ServerDiagnostics;
    serverRssPsMb: number | null;
  };
  const snapshot = async (): Promise<Snapshot> => {
    const heap = await settleHeap(cdp);
    const renderer = await rendererDiagnostics(page);
    const server = await serverDiagnostics(page, true);
    expect(server.gcRan).toBe(true);
    return { heap, renderer, server, serverRssPsMb: serverRssMb(await appServerPid(page)) };
  };

  await cycles(WARMUP.cycles);
  await switches(WARMUP.switches);
  await turns(WARMUP.turns);
  const reference = await snapshot();
  const thirds: Snapshot[] = [];
  for (let third = 0; third < SOAK_THIRDS; third++) {
    await cycles(PER_THIRD.cycles);
    await switches(PER_THIRD.switches);
    await turns(PER_THIRD.turns);
    thirds.push(await snapshot());
  }
  await closeAllPanels(page);
  for (const t of threads) await expect(rowOf(page, t)).toHaveAttribute("data-status", "idle");
  await sleep(SOAK_SETTLE_MS);
  const final = await snapshot();
  await screenshot(page, "perf-soak", "end");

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
    thirds: thirds.map((s) => ({
      heapUsedMb: toMb(s.heap.usedBytes),
      domNodes: s.heap.nodes,
      listeners: s.heap.jsEventListeners,
      serverHeapUsedMb: toMb(s.server.memory.heapUsed),
      serverRssMb: toMb(s.server.memory.rss),
    })),
  };
  perfEvidence("perf-soak", [{ reference, thirds, final }], metrics, conditions);
  expect(turnNo).toBe(WARMUP.turns + SOAK_THIRDS * PER_THIRD.turns);
  expectSane(metrics);
});

test("perf-respawn-under-load", async () => {
  test.setTimeout(RESPAWN_TEST_TIMEOUT_MS);
  const launched = await perfWithProject();
  const { page } = launched;
  const cdp = await openCdp(page);
  const conditions = await perfConditions(page);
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
  await screenshot(page, "perf-respawn-under-load", "streaming");

  // Watches the banner in the page (a timer, not rAF: it works in a hidden window).
  const banner = page.evaluate(
    ({ every, timeout }) =>
      new Promise<{ shownAt: number; goneAt: number }>((resolveWatch, rejectWatch) => {
        let shownAt: number | null = null;
        const started = performance.now();
        const timer = setInterval(() => {
          const now = performance.timeOrigin + performance.now();
          const el = document.querySelector<HTMLElement>('[data-testid="connection-banner"]');
          const visible = el !== null && el.offsetParent !== null;
          if (visible && shownAt === null) shownAt = now;
          if (!visible && shownAt !== null) {
            clearInterval(timer);
            resolveWatch({ shownAt, goneAt: now });
          }
          if (performance.now() - started > timeout) {
            clearInterval(timer);
            rejectWatch(new Error("connection banner did not show and hide"));
          }
        }, every);
      }),
    { every: POLL_INTERVAL_MS, timeout: RECONNECT_TIMEOUT_MS },
  );
  const killedAt = Date.now();
  process.kill(pid);
  const { shownAt, goneAt } = await banner;
  await startFrameProbe(page, cdp);
  await sleep(CATCH_UP_WINDOW_MS);
  const catchUp = await stopFrameProbe(page);

  const perPanel: { interrupted: number; duplicatedBlocks: number }[] = [];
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
  await screenshot(page, "perf-respawn-under-load", "recovered");
  for (const t of threads) await sendIn(panelOf(page, t), "echo after");
  for (const t of threads) {
    const panel = panelOf(page, t);
    await expect(assistantIn(panel)).toHaveText("You said: echo after", { timeout: UI_TIMEOUT_MS });
    await completedIn(panel);
  }
  await screenshot(page, "perf-respawn-under-load", "after");

  const metrics = {
    reconnectMs: goneAt - killedAt,
    bannerVisibleMs: goneAt - shownAt,
    catchUpLongTaskMaxMs: catchUp.longTaskMaxMs,
    catchUpLongTasks100: catchUp.longTasks100,
    catchUpMainBusyPct: catchUp.mainBusyPct,
    duplicatedBlocks: perPanel.reduce((s, p) => s + p.duplicatedBlocks, 0),
  };
  perfEvidence("perf-respawn-under-load", [{ catchUp, perPanel }], metrics, conditions);
  expect(metrics.reconnectMs).toBeGreaterThan(0);
  expectSane(metrics);
});

