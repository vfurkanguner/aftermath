import { expect, type Locator, type Page } from "@playwright/test";
import { panelOf, press, sendIn } from "./dock";
import type { Launched } from "./launch";
import {
  appServerPid,
  countLongTasks,
  countRaf,
  type FrameReport,
  medianOf,
  openCdp,
  perfConditions,
  type PerfConditions,
  sampleProcesses,
  startFrameProbe,
  stopFrameProbe,
} from "./perf";

/*
 * Phase 4b's `perf-idle` scenario, shared (remote-access Task 13 review I2): `perf-idle` runs it
 * as it always has, and `perf-remote-idle-existing` runs the same scenario with remote access on
 * and a paired Mac that is not connected, judged against `perf-idle`'s copied rows.
 *
 * 1. Calibration with nothing on screen: `ROUNDS` frame-probe windows of `CALIBRATION_MS`.
 * 2. `beforeDrafts` (perf-idle adds its project here), then four side-by-side drafts, an echo turn
 *    in each, every reply complete and every row idle; `afterTurns` (a screenshot).
 * 3. `ROUNDS` idle windows of `WINDOW_MS`: rAF calls, long tasks, and process CPU sampled every
 *    `SAMPLE_EVERY_MS` (renderer, main, GPU from `getAppMetrics`; the server from `ps`).
 * Returns the raw rounds, the metric medians and the run's conditions. Judging is the caller's.
 */

export const IDLE_ROUNDS = 3;
export const IDLE_CALIBRATION_MS = 3_000;
export const IDLE_WINDOW_MS = 10_000;
export const IDLE_SAMPLE_EVERY_MS = 1_000;
const FOUR_PANELS = 4;
const UI_TIMEOUT_MS = 10_000;
const MS_PER_SECOND = 1_000;

export type IdleWindow = {
  rafCalls: number;
  framesRan: number;
  rafCallsPerSec: number | null;
  longTasks: number;
  series: Awaited<ReturnType<ReturnType<typeof sampleProcesses>["stop"]>>;
};

export type IdleMetrics = {
  idleFrameP50Ms: number | null;
  idleFrameP95Ms: number | null;
  rafCallsPerSec: number | null;
  rendererCpuPct: number | null;
  mainCpuPct: number | null;
  gpuCpuPct: number | null;
  serverCpuPct: number | null;
  longTasks: number | null;
  idleMainBusyPct: number | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const panelById = (page: Page, panelId: string): Locator => page.locator(`[data-testid="chat-panel"][data-panel-id="${panelId}"]`);
const draftPanels = (page: Page): Locator => page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
const rowOf = (page: Page, threadId: string): Locator => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const assistantIn = (panel: Locator): Locator => panel.getByTestId("message-assistant").last();

async function completedIn(panel: Locator): Promise<void> {
  await expect(panel.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
}

async function startIn(page: Page, panelId: string, text: string): Promise<string> {
  const panel = panelById(page, panelId);
  await sendIn(panel, text);
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  return (await panel.getAttribute("data-thread-id"))!;
}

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

export async function idleScenario(
  launched: Launched,
  hooks: {
    onCalibration?: (report: FrameReport) => void;
    beforeDrafts?: () => Promise<void>;
    afterTurns?: (page: Page) => Promise<void>;
  } = {},
): Promise<{ calibrations: FrameReport[]; windows: IdleWindow[]; metrics: IdleMetrics; conditions: PerfConditions }> {
  const { page, app } = launched;
  const cdp = await openCdp(page);

  // Calibration with nothing on screen.
  const conditions = await perfConditions(page);
  const calibrations: FrameReport[] = [];
  for (let round = 0; round < IDLE_ROUNDS; round++) {
    await startFrameProbe(page, cdp);
    await sleep(IDLE_CALIBRATION_MS);
    const report = await stopFrameProbe(page);
    hooks.onCalibration?.(report);
    calibrations.push(report);
  }

  await hooks.beforeDrafts?.();
  const ids = await fourDrafts(page);
  const threads: string[] = [];
  for (let i = 0; i < ids.length; i++) threads.push(await startIn(page, ids[i]!, `echo i${i + 1}`));
  for (let i = 0; i < threads.length; i++) {
    const panel = panelOf(page, threads[i]!);
    await expect(assistantIn(panel)).toHaveText(`You said: echo i${i + 1}`, { timeout: UI_TIMEOUT_MS });
    await completedIn(panel);
    await expect(rowOf(page, threads[i]!)).toHaveAttribute("data-status", "idle", { timeout: UI_TIMEOUT_MS });
  }
  await hooks.afterTurns?.(page);

  const pid = await appServerPid(page);
  const windows: IdleWindow[] = [];
  for (let round = 0; round < IDLE_ROUNDS; round++) {
    const sampler = sampleProcesses(app, pid, IDLE_SAMPLE_EVERY_MS);
    const [raf, longTasks] = await Promise.all([countRaf(page, IDLE_WINDOW_MS), countLongTasks(page, IDLE_WINDOW_MS)]);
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

  const metrics: IdleMetrics = {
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
  return { calibrations, windows, metrics, conditions };
}
