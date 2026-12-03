import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { press } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { seedMediaRepo } from "./helpers/media";
import { rawRpc } from "./helpers/observe";
import {
  POLL_INTERVAL_MS,
  clockOffset,
  launchPerf,
  launchTimed,
  median,
  openCdp,
  perfConditions,
  serverDiagnostics,
  settleHeap,
  type ServerDiagnostics,
} from "./helpers/perf";
import { addProject, makeGitRepo } from "./helpers/project";
import { createReporter, PERF_TAG } from "./helpers/report";
import { LONG_THREAD_SEED, onlyProjectId, replyHeading, seedLongThread, seedOpenTurn } from "./helpers/seed";
import { SMALL_SEED, seedUsageTurns } from "./helpers/usage";
import {
  APPEND_P95_MAX_MS,
  LEAK_HEAP_SLACK_BYTES,
  LEAK_LISTENERS_SLACK,
  LEAK_NODES_SLACK,
  USAGE_CYCLES,
  USAGE_HISTORY,
  USAGE_PANEL_LONG_TASK_MAX_MS,
  USAGE_PANEL_OPEN_MAX_MS,
  USAGE_SERVER_QUERY_MAX_MS,
  USAGE_SUBSCRIPTIONS_AFTER,
  USAGE_TIMERS_AFTER,
  USAGE_WATCHERS_AFTER,
  chatBudgetMax,
  machineLoad,
  perfRecord,
  seedUsageHistory,
  type ExpectedTotals,
} from "./helpers/usage-perf";

/*
 * Phase 5b, Task 7: the usage panel's perf and leak budgets on the real built app (hidden
 * windows, owner's rule). Each † test writes `<test>.json` (numbers and booleans only, plus the
 * host's load at the time) and `perf.json` rows through `perfRecord`; the hard lines are never
 * relaxed. These tests share `phase-5b`'s reporter, so `report.json` lists Task 6 and Task 7.
 */

const PHASE = "phase-5b";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const OPEN_TIMEOUT_MS = 30_000;
const STREAM_DONE_TIMEOUT_MS = 60_000;
const TEN_K_TEST_MS = 300_000;
const LEAK_TEST_MS = 180_000;
const CHAT_TEST_MS = 600_000;
const SERVER_QUERIES = 10;
const PANEL_OPENS = 5;
const BARS = 30;
const POLL_WATCHERS_MS = 5_000;
const LONG_TASK_SETTLE_MS = 150;
/** Phase 4b's `perf-long-thread` constants, mirrored: cold launches, warm opens, throttled opens. */
const COLD_OPEN_LAUNCHES = 3;
const WARM_OPENS = 5;
const THROTTLE_RATE = 4;
const THROTTLED_OPENS = 3;
const LAYOUT_SAVED_MS = 1_500;
const SEEDED_LAUNCHES = 3;
const STREAM_ROUNDS = 3;
const SUMMARY_READ_EVERY_MS = 250;
const LONG_FIXTURE = "stream-perf";
const TOKEN_THOUSAND = 1_000;
const TOKEN_MILLION = 1_000_000;
const TOKEN_ROUND_UP = 999_950;
const COST_TOLERANCE = 1e-6;
/** A v2 usage body for every seeded turn of the 500-turn thread. */
const V2_USAGE = {
  inputTokens: 1_200,
  outputTokens: 300,
  costUsd: 0.0123,
  cacheReadTokens: 800,
  cacheCreationTokens: 100,
  model: "claude-sonnet-4-6",
  models: [
    {
      model: "claude-sonnet-4-6",
      inputTokens: 1_200,
      outputTokens: 300,
      cacheReadTokens: 800,
      cacheCreationTokens: 100,
      costUsd: 0.0123,
    },
  ],
} as const;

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

function repo(): string {
  const r = makeGitRepo();
  tempDirs.push(dirname(r));
  return r;
}

function dataRoot(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

async function launch(dataDir?: string): Promise<Launched> {
  const launched = await launchPerf(dataDir === undefined ? {} : { dataDir });
  apps.push(launched);
  await connected(launched.page);
  return launched;
}

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

async function closeApp(launched: Launched): Promise<void> {
  await launched.app.close();
  apps = apps.filter((a) => a !== launched);
}

/** The renderer's own zone and local day (the panel buckets by these). */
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

const usagePanel = (page: Page): Locator => page.getByTestId("usage-panel");
const bars = (page: Page): Locator => page.getByTestId("usage-chart-bar");
const tile = (page: Page, range: string): Locator =>
  page.locator(`[data-testid="usage-tile"][data-range="${range}"]`);

/** `formatTokens` of the plan's Global Constraints, for the agreement check only. */
function formatTokens(n: number): string {
  const trim = (v: number) => v.toFixed(1).replace(/\.0$/, "");
  if (n < TOKEN_THOUSAND) return String(n);
  if (n < TOKEN_ROUND_UP) return `${trim(n / TOKEN_THOUSAND)}k`;
  return `${trim(n / TOKEN_MILLION)}M`;
}

async function closeUsage(page: Page): Promise<void> {
  await press(page, "Meta+KeyW");
  await expect(usagePanel(page)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
}

const serverUsage = async (page: Page): Promise<ServerDiagnostics & { usage: { watchers: number } }> =>
  (await serverDiagnostics(page, false)) as ServerDiagnostics & { usage: { watchers: number } };

type RendererUsage = { usage: { subscriptions: number; timers: number } };
const rendererUsage = (page: Page): Promise<RendererUsage["usage"]> =>
  page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => RendererUsage }).__aftermathDiag;
    if (typeof probe !== "function") throw new Error("window.__aftermathDiag is missing");
    return probe().usage;
  });

// ---- tests ----

test("perf-usage-10k", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEN_K_TEST_MS);
  const dataDir = dataRoot();
  const first = await launch(dataDir);
  const { tz, endDay } = await rendererDay(first.page);
  await closeApp(first);
  const expected: ExpectedTotals = seedUsageHistory(dataDir, tz, endDay, USAGE_HISTORY);
  const loadBefore = machineLoad();
  const { page } = await launch(dataDir);
  const conditions = await perfConditions(page);

  // Ten summaries, the first cold: 30d, then today and 7d alternating.
  const ranges = ["30d", ...Array.from({ length: SERVER_QUERIES - 1 }, (_, i) => (i % 2 === 0 ? "today" : "7d"))];
  const queryMs: number[] = [];
  for (const range of ranges) {
    const exit = await rawRpc(page, "GetUsageSummary", { timeZone: tz, endDay, range });
    if (!exit.ok) throw new Error(`GetUsageSummary failed: ${exit.tag}`);
    queryMs.push((exit.value as { queryMs: number }).queryMs);
  }
  expect(queryMs).toHaveLength(SERVER_QUERIES);
  const loadAfterQueries = machineLoad();

  // The panel: a capture listener stamps the click, a MutationObserver sees ready with 30 bars.
  await page.evaluate(() => {
    const w = window as unknown as { __uClickAt?: number; __uLongMax?: number; __uArmed?: boolean };
    if (w.__uArmed === true) return;
    window.addEventListener(
      "click",
      (e) => {
        if (e.target instanceof Element && e.target.closest('[data-testid="open-usage"]')) w.__uClickAt = performance.now();
      },
      { capture: true },
    );
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__uLongMax = Math.max(w.__uLongMax ?? 0, entry.duration);
    }).observe({ type: "longtask" });
    w.__uArmed = true;
  });
  const opens: { openMs: number; longTaskMaxMs: number }[] = [];
  for (let i = 0; i < PANEL_OPENS; i++) {
    await page.evaluate(() => {
      const w = window as unknown as { __uClickAt?: number; __uLongMax?: number };
      w.__uClickAt = undefined;
      w.__uLongMax = 0;
    });
    const ready = page.evaluate(
      ({ bars: want, timeoutMs }) =>
        new Promise<number>((resolveOpen, rejectOpen) => {
          const w = window as unknown as { __uClickAt?: number };
          const check = (): void => {
            const panel = document.querySelector('[data-testid="usage-panel"]');
            if (
              panel?.getAttribute("data-state") === "ready" &&
              panel.querySelectorAll('[data-testid="usage-chart-bar"]').length === want &&
              w.__uClickAt !== undefined
            ) {
              observer.disconnect();
              resolveOpen(performance.now() - w.__uClickAt);
            }
          };
          const observer = new MutationObserver(check);
          observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["data-state"],
          });
          setTimeout(() => {
            observer.disconnect();
            rejectOpen(new Error("the usage panel never became ready"));
          }, timeoutMs);
        }),
      { bars: BARS, timeoutMs: OPEN_TIMEOUT_MS },
    );
    await page.getByTestId("open-usage").click();
    const openMs = await ready;
    await sleep(LONG_TASK_SETTLE_MS);
    const longTaskMaxMs = await page.evaluate(() => (window as unknown as { __uLongMax?: number }).__uLongMax ?? 0);
    opens.push({ openMs, longTaskMaxMs });
    if (i === 0) await screenshot(page, "perf-usage-10k", "panel-open");
    if (i < PANEL_OPENS - 1) await closeUsage(page);
  }
  const loadAfterOpens = machineLoad();

  // Agreement only (the exact proof is `panel-totals-match-seed`): the 30-day tile and the
  // 30 bars equal the generator's totals.
  const sub = tile(page, "30d").locator(":scope > div").nth(2);
  await expect(sub).toHaveText(`${formatTokens(expected.tokens)} tokens · ${expected.turns} turns`);
  expect(expected.unknownCostTurns).toBeGreaterThan(0);
  await expect(tile(page, "30d").locator("[data-value]")).toHaveText(/^≥ \$/);
  const barRows = await bars(page).evaluateAll((els) =>
    els.map((el) => ({ tokens: el.getAttribute("data-tokens"), cost: el.getAttribute("data-cost") })),
  );
  expect(barRows).toHaveLength(BARS);
  const barTokens = barRows.reduce((sum, b) => sum + Number(b.tokens), 0);
  const barCost = barRows.reduce((sum, b) => sum + (b.cost === null || b.cost === "null" ? 0 : Number(b.cost)), 0);
  expect(barTokens).toBe(expected.tokens);
  expect(Math.abs(barCost - expected.costUsd)).toBeLessThan(COST_TOLERANCE);
  await screenshot(page, "perf-usage-10k", "totals-agree");

  const queryMaxMs = Math.max(...queryMs);
  const openMedianMs = median(opens.map((o) => o.openMs));
  const openLongTaskMaxMs = Math.max(...opens.map((o) => o.longTaskMaxMs));
  evidence("perf-usage-10k", {
    test: "perf-usage-10k",
    history: USAGE_HISTORY,
    seededTurns30d: expected.turns,
    queryMs,
    queryMaxMs,
    opens,
    openMedianMs,
    openLongTaskMaxMs,
    conditions,
    machine: { before: loadBefore, afterQueries: loadAfterQueries, afterOpens: loadAfterOpens },
  });
  perfRecord("perf-usage-10k", "queryMaxMs", queryMaxMs, USAGE_SERVER_QUERY_MAX_MS);
  perfRecord("perf-usage-10k", "openMedianMs", openMedianMs, USAGE_PANEL_OPEN_MAX_MS);
  perfRecord("perf-usage-10k", "openLongTaskMaxMs", openLongTaskMaxMs, USAGE_PANEL_LONG_TASK_MAX_MS);
});

test("usage-panel-open-close-20", { tag: PERF_TAG }, async () => {
  test.setTimeout(LEAK_TEST_MS);
  const dataDir = dataRoot();
  const first = await launch(dataDir);
  const { tz, endDay } = await rendererDay(first.page);
  await closeApp(first);
  seedUsageTurns(dataDir, SMALL_SEED(tz, endDay));
  const loadBefore = machineLoad();
  const { page } = await launch(dataDir);
  const cdp = await openCdp(page);

  const cycle = async (): Promise<void> => {
    await page.keyboard.press("Meta+KeyU");
    await expect(usagePanel(page)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
    await closeUsage(page);
  };
  await cycle();
  const before = await settleHeap(cdp);
  for (let i = 0; i < USAGE_CYCLES; i++) await cycle();
  const after = await settleHeap(cdp);
  await screenshot(page, "usage-panel-open-close-20", "after-cycles");

  const listenersGrowth = after.jsEventListeners - before.jsEventListeners;
  const nodesGrowth = after.nodes - before.nodes;
  const heapGrowthBytes = after.usedBytes - before.usedBytes;
  // The unsubscribe reaches the server a moment after the unmount: poll, never sleep.
  await expect
    .poll(async () => (await serverUsage(page)).usage.watchers, { timeout: POLL_WATCHERS_MS })
    .toBeLessThanOrEqual(USAGE_WATCHERS_AFTER);
  const serverWatchersAfter = (await serverUsage(page)).usage.watchers;
  const renderer = await rendererUsage(page);
  evidence("usage-panel-open-close-20", {
    test: "usage-panel-open-close-20",
    cycles: USAGE_CYCLES,
    before,
    after,
    listenersGrowth,
    nodesGrowth,
    heapGrowthBytes,
    serverWatchersAfter,
    rendererSubscriptionsAfter: renderer.subscriptions,
    rendererTimersAfter: renderer.timers,
    machine: { before: loadBefore, after: machineLoad() },
  });
  perfRecord("usage-panel-open-close-20", "listenersGrowth", listenersGrowth, LEAK_LISTENERS_SLACK);
  perfRecord("usage-panel-open-close-20", "nodesGrowth", nodesGrowth, LEAK_NODES_SLACK);
  perfRecord("usage-panel-open-close-20", "heapGrowthBytes", heapGrowthBytes, LEAK_HEAP_SLACK_BYTES);
  perfRecord("usage-panel-open-close-20", "serverWatchersAfter", serverWatchersAfter, USAGE_WATCHERS_AFTER);
  perfRecord("usage-panel-open-close-20", "rendererSubscriptionsAfter", renderer.subscriptions, USAGE_SUBSCRIPTIONS_AFTER);
  perfRecord("usage-panel-open-close-20", "rendererTimersAfter", renderer.timers, USAGE_TIMERS_AFTER);
});

test("perf-usage-does-not-slow-chat", { tag: PERF_TAG }, async () => {
  test.setTimeout(CHAT_TEST_MS);
  const dataDir = dataRoot();
  const mediaRepo = repo();
  seedMediaRepo(mediaRepo);
  const setup = await launch(dataDir);
  await addProject(setup, mediaRepo);
  const { tz, endDay } = await rendererDay(setup.page);
  await closeApp(setup);
  // The phase-4b long thread (500 turns, 69k rows), every turn carrying a v2 usage event, in a
  // database that also holds the 10k-turn usage history: the triggers have projected both.
  const projectId = onlyProjectId(dataDir);
  const { threadId, rows } = seedLongThread(dataDir, { projectId, ...LONG_THREAD_SEED, usage: V2_USAGE });
  seedUsageHistory(dataDir, tz, endDay, USAGE_HISTORY);
  const lastHeading = replyHeading(LONG_THREAD_SEED.turns);
  const loadBefore = machineLoad();
  const rowOf = (page: Page): Locator => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

  // Phase 4b's open: click -> the first frame that shows the last reply inside the log.
  const openOnce = async (page: Page): Promise<number> => {
    await page.evaluate(() => {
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
    await rowOf(page).click();
    return opened;
  };
  const closeIt = async (page: Page) => {
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  };

  // Cold opens: the first open after a launch, once per launch.
  const colds: number[] = [];
  let launched: Launched | undefined;
  for (let i = 0; i < COLD_OPEN_LAUNCHES; i++) {
    launched = await launch(dataDir);
    const page = launched.page;
    while ((await page.getByTestId("dock-tab").count()) > 0) await press(page, "Meta+KeyW");
    await expect(rowOf(page)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    colds.push(await openOnce(page));
    await closeIt(page);
    if (i < COLD_OPEN_LAUNCHES - 1) {
      await sleep(LAYOUT_SAVED_MS);
      await closeApp(launched);
    }
  }
  const { page } = launched!;
  const conditions = await perfConditions(page);
  const cdp = await openCdp(page);
  // One uncounted open pays the one-time costs, then the warm opens and the throttled ones.
  await openOnce(page);
  await closeIt(page);
  const warm: number[] = [];
  for (let i = 0; i < WARM_OPENS; i++) {
    warm.push(await openOnce(page));
    if (i === 0) await screenshot(page, "perf-usage-does-not-slow-chat", "long-thread-open");
    await closeIt(page);
  }
  const throttled: number[] = [];
  for (let i = 0; i < THROTTLED_OPENS; i++) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE_RATE });
    try {
      throttled.push(await openOnce(page));
    } finally {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    }
    await closeIt(page);
  }
  await sleep(LAYOUT_SAVED_MS);
  const loadAfterOpens = machineLoad();
  await closeApp(launched!);

  // Seeded start-up: the boot with the 500-turn thread, the 10k history and an open turn to recover.
  const seeded: number[] = [];
  for (let i = 0; i < SEEDED_LAUNCHES; i++) {
    seedOpenTurn(dataDir, threadId);
    const timed = await launchTimed({ dataDir });
    apps.push(timed);
    const connectedAt = (await (
      await timed.page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="server-status"]')?.textContent ?? "";
          return text.startsWith("Connected") ? performance.timeOrigin + performance.now() : false;
        },
        undefined,
        { polling: POLL_INTERVAL_MS, timeout: CONNECT_TIMEOUT_MS },
      )
    ).jsonValue()) as number;
    const offset = await clockOffset(timed.page);
    seeded.push(connectedAt - offset - timed.launchedAt);
    await closeApp(timed);
  }
  const loadAfterStartup = machineLoad();

  // Appends with the usage panel open: a stream-perf reply in one panel, the Usage panel beside
  // it, and a summary read every SUMMARY_READ_EVERY_MS during the reply (summary reads share
  // the SQLite connection with the appends).
  const live = await launch(dataDir);
  const lp = live.page;
  while ((await lp.getByTestId("dock-tab").count()) > 0) await press(lp, "Meta+KeyW");
  await lp.locator(`[data-testid="project-new-chat"][data-project-id="${projectId}"]`).click();
  const draft = lp.locator('[data-testid="chat-panel"][data-panel-kind="draft"]').first();
  await expect(draft).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const draftId = (await draft.getAttribute("data-panel-id"))!;
  await press(lp, "Meta+Backslash");
  await lp.keyboard.press("Meta+KeyU");
  await expect(usagePanel(lp)).toHaveAttribute("data-state", "ready", { timeout: UI_TIMEOUT_MS });
  await screenshot(lp, "perf-usage-does-not-slow-chat", "usage-beside-chat");
  const chat = lp.locator(`[data-testid="chat-panel"][data-panel-id="${draftId}"]`);
  const appendP95: number[] = [];
  let summariesRead = 0;
  for (let round = 0; round < STREAM_ROUNDS; round++) {
    let reading = true;
    const reader = (async () => {
      while (reading) {
        await rawRpc(lp, "GetUsageSummary", { timeZone: tz, endDay, range: "30d" });
        summariesRead++;
        await sleep(SUMMARY_READ_EVERY_MS);
      }
    })();
    try {
      await chat.getByTestId("composer-input").fill(`${LONG_FIXTURE} r${round}`);
      await chat.getByTestId("composer-send").click();
      await expect(lp.getByTestId("turn-running")).toHaveCount(0, { timeout: STREAM_DONE_TIMEOUT_MS });
    } finally {
      reading = false;
      await reader;
    }
    await expect(chat.getByTestId("message-assistant").last()).toContainText(`Long ${LONG_FIXTURE} r${round}:`);
    const diag = await serverDiagnostics(lp, false);
    expect(diag.appends.count).toBeGreaterThan(0);
    appendP95.push(diag.appends.p95Ms);
  }
  expect(summariesRead).toBeGreaterThan(0);
  await screenshot(lp, "perf-usage-does-not-slow-chat", "after-streams");
  const loadAfterStreams = machineLoad();

  const metrics = {
    coldOpenMs: median(colds),
    openMs: median(warm),
    throttledOpenMs: median(throttled),
    launchToConnectedSeededMs: median(seeded),
    appendP95Ms: median(appendP95),
  };
  const budgets = {
    coldOpenMs: chatBudgetMax("perf-long-thread.coldOpenMs"),
    openMs: chatBudgetMax("perf-long-thread.openMs"),
    throttledOpenMs: chatBudgetMax("perf-long-thread.throttledOpenMs"),
    launchToConnectedSeededMs: chatBudgetMax("perf-startup.launchToConnectedSeededMs"),
  };
  evidence("perf-usage-does-not-slow-chat", {
    test: "perf-usage-does-not-slow-chat",
    seededRows: rows,
    usageHistoryTurns: USAGE_HISTORY.turns,
    colds,
    warm,
    throttled,
    throttleRate: THROTTLE_RATE,
    seeded,
    appendP95,
    summariesRead,
    metrics,
    budgets: { ...budgets, appendP95Ms: APPEND_P95_MAX_MS },
    conditions,
    machine: { before: loadBefore, afterOpens: loadAfterOpens, afterStartup: loadAfterStartup, afterStreams: loadAfterStreams },
  });
  for (const [metric, max] of Object.entries(budgets) as [keyof typeof budgets, number][]) {
    expect.soft(metrics[metric], `${metric} = ${metrics[metric]} over phase 4b's budget ≤ ${max}`).toBeLessThanOrEqual(max);
  }
  perfRecord("perf-usage-does-not-slow-chat", "appendP95Ms", metrics.appendP95Ms, APPEND_P95_MAX_MS);
});
