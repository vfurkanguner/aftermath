// Phase 10 perf and leak tests (Task 5, run alone in Task 6/10: workers 1, medians of ≥ 3 rounds,
// H never relaxed). Every metric goes to `e2e/artifacts/phase-10/perf.json` through `mergePerf`.
// Same safety rules as phase-10.spec.ts (scratch home, scripted agent, account-CLI stand-in).
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { rpcCard } from "./helpers/board";
import { seedSearchCorpus10k } from "./helpers/demo-seed";
import { panelOf } from "./helpers/dock";
import { fakeClaudeJson, MCP_PARSE_FILE_BYTES, MCP_PARSE_SERVERS, MCP_SHARE_PARSE_MS, MCP_SHARE_RESOLVE_WARM_P95_MS, MCP_WARM_TURNS, mcpEchoTurn, mcpShareDiag, writeSharedMcp } from "./helpers/mcp-share";
import { median, openCdp, percentile, rendererCounters, serverStartedAt, startFrameProbe, stopFrameProbe } from "./helpers/perf";
import {
  closeApp,
  createThread,
  disposeTracker,
  downgradeTo0009,
  FILE_INDEX_REFRESH_MAX_MS,
  FRESHNESS_TURNS,
  homeOf,
  launchTracked,
  LEAK_HEAP_SLACK_BYTES,
  LEAK_LISTENERS_SLACK,
  LEAK_NODES_SLACK,
  MERMAID_ORPHAN_NODES,
  MOTION_FRAME_ROUNDS,
  newTracker,
  p10,
  p10Diag,
  p10RendererDiag,
  PERF_ROUNDS,
  recordP10Perf,
  RICH_CYCLES,
  RICH_FOUR_STREAMS_LONG_TASKS50,
  RICH_MERMAID_EVERY,
  RICH_THREAD_OPEN_MS,
  RICH_THREAD_TURNS,
  rpcTurn,
  scrollChatTo,
  scrollChatToBottom,
  search,
  SEARCH_FRESHNESS_P95_MS,
  SEARCH_INDEX_CHUNK_P95_MS,
  SEARCH_MIGRATION_10K_MAX_MS,
  SEARCH_SERVER_QUERY_P95_MS,
  setReducedMotion,
  setupP10,
  sleep,
  SPOTLIGHT_CYCLES,
  SPOTLIGHT_FIRST_KEY_LOST,
  SPOTLIGHT_KEY_TO_RESULTS_P95_MS,
  SPOTLIGHT_OPEN_MS,
  SPOTLIGHT_OPEN_ROUNDS,
  SPOTLIGHT_TYPING_P95_MS,
  TRANSITION_DROPPED_FRAME_PCT,
  TRANSITION_LONG_TASKS50,
  TURN_RAIL_CLICK_REVEAL_MS,
  TURN_RAIL_CYCLES,
  TURN_RAIL_HOVER_OPEN_MS,
  TURN_RAIL_HOVER_PREVIEW_MS,
  TURN_RAIL_HOVER_ROUNDS,
  TURN_RAIL_MOUNT_MS,
  TURN_RAIL_ROUNDS,
  TURN_RAIL_SCROLL_DROPPED_FRAME_PCT,
  TURN_RAIL_SCROLL_TICK_RENDERS,
  UI_MS,
  waitIndexed,
  waitTurnEnd,
  withDb,
  type P10Env,
} from "./helpers/phase10";
import { loadCorpus, type Corpus } from "./helpers/markdown";
import { seedLongThread, LONG_THREAD_SEED } from "./helpers/seed";
import { closeSpotlight, openSpotlight, SPOTLIGHT_KEY, spotlightInput, spotlightOpen } from "./helpers/spotlight";
import { mountCount, mountSample, openPreview, railCounters, tickOf } from "./helpers/turn-rail";

const { screenshot, evidence, record, writeReport } = p10;
const tr = newTracker();
const PERF_TEST_MS = 600_000;
const SETTLE_MS = 300;
const KEY_GAP_MS = 80;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const uid = (): string => randomUUID().replace(/-/g, "").slice(0, 8);

async function openById(page: Page, threadId: string): Promise<Locator> {
  await page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).first().click();
  const panel = panelOf(page, threadId);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
}

async function relaunched(e: P10Env): Promise<P10Env> {
  const launched = await launchTracked(tr, e.h);
  return { ...e, launched, app: launched.app, page: launched.page };
}

/** The 10k corpus on a closed app; returns the relaunched env and the corpus. */
async function corpusEnv(): Promise<{ e: P10Env; corpus: ReturnType<typeof seedSearchCorpus10k> }> {
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const corpus = seedSearchCorpus10k(e0.dataDir);
  return { e: await relaunched(e0), corpus };
}

/**
 * A 200-turn rich thread (closed app): replies cycle tables, math, alerts and footnotes, with a
 * mermaid diagram every 20th turn.
 */
function seedRichThread(dataDir: string, projectId: string, turns: number): string {
  const rich: Corpus[] = ["math", "alerts", "footnotes", "tables-wide", "currency"];
  const { threadId } = seedLongThread(dataDir, { ...LONG_THREAD_SEED, turns, projectId });
  withDb(dataDir, (db) => {
    const rows = db.prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'user-message' ORDER BY seq").all(threadId) as { t: string }[];
    const firstDelta = db.prepare("SELECT seq FROM messages WHERE thread_id = ? AND turn_id = ? AND type = 'text-delta' ORDER BY seq LIMIT 1");
    const setText = db.prepare("UPDATE messages SET body = json_set(body, '$.text', ?) WHERE thread_id = ? AND seq = ?");
    const clear = db.prepare("UPDATE messages SET body = json_set(body, '$.text', '') WHERE thread_id = ? AND turn_id = ? AND type = 'text-delta' AND seq > ?");
    db.exec("BEGIN");
    rows.forEach((r, i) => {
      const n = i + 1;
      const text = n % RICH_MERMAID_EVERY === 0 ? loadCorpus("mermaid") : loadCorpus(rich[i % rich.length]!);
      const first = (firstDelta.get(threadId, r.t) as { seq: number }).seq;
      setText.run(text, threadId, first);
      clear.run(threadId, r.t, first);
    });
    db.exec("COMMIT");
    db.prepare("UPDATE threads SET title = 'Rich history' WHERE id = ?").run(threadId);
  });
  return threadId;
}

/** Records leaks of `after` vs `base` (H) under `test`. */
function recordLeaks(test: string, base: { jsEventListeners: number; nodes: number; heapUsed: number }, after: typeof base): void {
  recordP10Perf(test, "LEAK_LISTENERS_SLACK", after.jsEventListeners - base.jsEventListeners, LEAK_LISTENERS_SLACK, { hard: true });
  recordP10Perf(test, "LEAK_NODES_SLACK", after.nodes - base.nodes, LEAK_NODES_SLACK, { hard: true });
  recordP10Perf(test, "LEAK_HEAP_SLACK_BYTES", after.heapUsed - base.heapUsed, LEAK_HEAP_SLACK_BYTES, { hard: true });
}

// ---------------------------------------------------------------- search

test("perf-spotlight-10k", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-spotlight-10k";
  const { e, corpus } = await corpusEnv();
  await waitIndexed(e.page, 180_000);
  // File index refresh of the 20k-path repo (first file query of that project).
  await search(e.page, "src", { kinds: ["file"], projectId: corpus.projectIds[0]! });
  const refresh = (await p10Diag(e.page)).search.fileRefreshMs.maxMs;
  recordP10Perf(t, "FILE_INDEX_REFRESH_MAX_MS", refresh, FILE_INDEX_REFRESH_MAX_MS, { measured: { paths: 20_000 } });
  // 40 queries typed into Spotlight: key → frame showing that query's hits; keydown → next frame.
  await openSpotlight(e.page);
  const cdp = await openCdp(e.page);
  await e.page.evaluate(() => {
    const w = window as unknown as { __amKr?: { expect: string; down: number; results: number[] } };
    const s = { expect: "", down: 0, results: [] as number[] };
    w.__amKr = s;
    window.addEventListener("keydown", (ev) => (s.down = ev.timeStamp), true);
    const root = document.querySelector('[data-testid="spotlight"]')!;
    new MutationObserver(() => {
      if (s.expect === "") return;
      const marks = Array.from(root.querySelectorAll('[data-testid^="spotlight-group-"]:not([data-testid="spotlight-group-command"]) mark'));
      if (marks.some((m) => (m.textContent ?? "").toLowerCase().startsWith(s.expect))) {
        const down = s.down;
        s.expect = "";
        requestAnimationFrame((ft) => s.results.push(ft - down));
      }
    }).observe(root, { subtree: true, childList: true, characterData: true });
  });
  await startFrameProbe(e.page, cdp);
  const tooks: number[] = [];
  for (const q of corpus.queries) {
    await spotlightInput(e.page).fill("");
    await sleep(SETTLE_MS);
    const token = q.split(" ")[0]!.toLowerCase();
    for (let i = 0; i < q.length; i++) {
      if (i === q.length - 1) await e.page.evaluate((tok) => ((window as unknown as { __amKr: { expect: string } }).__amKr.expect = tok), token);
      await e.page.keyboard.type(q[i]!);
      await sleep(KEY_GAP_MS);
    }
    await expect.poll(() => e.page.evaluate(() => (window as unknown as { __amKr: { expect: string } }).__amKr.expect), { timeout: UI_MS }).toBe("");
    tooks.push((await search(e.page, q)).tookMs);
  }
  const frames = await stopFrameProbe(e.page);
  const keyToResults = await e.page.evaluate(() => (window as unknown as { __amKr: { results: number[] } }).__amKr.results);
  recordP10Perf(t, "SPOTLIGHT_TYPING_P95_MS", frames.keyToFrameP95Ms, SPOTLIGHT_TYPING_P95_MS, { hard: true, measured: { keystrokes: frames.keystrokes } });
  recordP10Perf(t, "SPOTLIGHT_KEY_TO_RESULTS_P95_MS", keyToResults.length === 0 ? null : percentile(keyToResults, 95), SPOTLIGHT_KEY_TO_RESULTS_P95_MS, { measured: { samples: keyToResults.length } });
  const queryMs = (await p10Diag(e.page)).search.queryMs;
  recordP10Perf(t, "SEARCH_SERVER_QUERY_P95_MS", queryMs.p95Ms, SEARCH_SERVER_QUERY_P95_MS, { measured: { queries: corpus.queries.length, tookP95Ms: percentile(tooks, 95), samples: queryMs.count } });
  await screenshot(e.page, t, "results");
  evidence(t, { turns: corpus.turns, queries: corpus.queries.length, keyToResultsSamples: keyToResults.length });
});

test("search-backfill-10k", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "search-backfill-10k";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const corpus = seedSearchCorpus10k(e0.dataDir);
  downgradeTo0009(e0.dataDir);
  const up = await relaunched(e0);
  const upBootMs = (await serverStartedAt(up.page)) - up.launched.launchedAt;
  await waitIndexed(up.page, 180_000);
  const chunk = (await p10Diag(up.page)).search.chunkMs;
  await closeApp(tr, up);
  const again = await relaunched(e0);
  const plainBootMs = (await serverStartedAt(again.page)) - again.launched.launchedAt;
  const migrationMs = Math.max(0, upBootMs - plainBootMs);
  recordP10Perf(t, "SEARCH_MIGRATION_10K_MAX_MS", migrationMs, SEARCH_MIGRATION_10K_MAX_MS, { measured: { upgradeBootMs: upBootMs, migratedBootMs: plainBootMs, method: "boot with the migration minus the next boot" } });
  recordP10Perf(t, "SEARCH_INDEX_CHUNK_P95_MS", chunk.p95Ms, SEARCH_INDEX_CHUNK_P95_MS, { measured: { chunks: chunk.count } });
  evidence(t, { turns: corpus.turns, migrationMs, chunkP95Ms: chunk.p95Ms });
});

test("search-freshness", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "search-freshness";
  const e = await setupP10(tr);
  const thread = await createThread(e.page, e.projectId, "Freshness");
  const samples: number[] = [];
  for (let i = 0; i < FRESHNESS_TURNS; i++) {
    const word = `fresh${uid()}word`;
    const end = await rpcTurn(e.page, e.dataDir, thread.id, `quiet ${word}`);
    const persistedAt = Date.parse(end.at);
    let foundAt = 0;
    await expect
      .poll(
        async () => {
          const hit = (await search(e.page, word, { kinds: ["turn"] })).hits.length > 0;
          if (hit) foundAt = Date.now();
          return hit;
        },
        { timeout: 10_000, intervals: [10] },
      )
      .toBe(true);
    samples.push(foundAt - persistedAt);
  }
  recordP10Perf(t, "SEARCH_FRESHNESS_P95_MS", percentile(samples, 95), SEARCH_FRESHNESS_P95_MS, { measured: { turns: samples.length, medianMs: median(samples) } });
  evidence(t, { turns: samples.length, p95Ms: percentile(samples, 95) });
});

// ---------------------------------------------------------------- spotlight

test("spotlight-open-close-50", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "spotlight-open-close-50";
  const e = await setupP10(tr);
  await createThread(e.page, e.projectId, "abc thread");
  // Warm once, then the baseline.
  await openSpotlight(e.page);
  await closeSpotlight(e.page);
  const base = await rendererCounters(e.page);
  const baseSubs = (await p10RendererDiag(e.page)).spotlight.subscriptions;
  // Open time: ⌘K keydown → first frame with spotlight[data-state=open].
  await e.page.evaluate(() => {
    const w = window as unknown as { __amOpen?: { down: number; samples: number[] } };
    const s = { down: 0, samples: [] as number[] };
    w.__amOpen = s;
    window.addEventListener("keydown", (ev) => {
      if (ev.metaKey && ev.key.toLowerCase() === "k") s.down = ev.timeStamp;
    }, true);
    new MutationObserver(() => {
      if (s.down === 0 || document.querySelector('[data-testid="spotlight"][data-state="open"]') === null) return;
      const down = s.down;
      s.down = 0;
      requestAnimationFrame((ft) => s.samples.push(ft - down));
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
  });
  let lost = 0;
  for (let i = 0; i < SPOTLIGHT_OPEN_ROUNDS; i++) {
    await e.page.keyboard.press(SPOTLIGHT_KEY);
    await e.page.keyboard.type("abc");
    await expect(spotlightOpen(e.page)).toBeVisible({ timeout: UI_MS });
    lost = Math.max(lost, 3 - (await spotlightInput(e.page).inputValue()).length);
    await closeSpotlight(e.page);
  }
  const opens = await e.page.evaluate(() => (window as unknown as { __amOpen: { samples: number[] } }).__amOpen.samples);
  recordP10Perf(t, "SPOTLIGHT_OPEN_MS", opens.length === 0 ? null : median(opens), SPOTLIGHT_OPEN_MS, { measured: { samples: opens.length } });
  recordP10Perf(t, "SPOTLIGHT_FIRST_KEY_LOST", lost, SPOTLIGHT_FIRST_KEY_LOST, { hard: true });
  for (let i = 0; i < SPOTLIGHT_CYCLES; i++) {
    await openSpotlight(e.page);
    await e.page.keyboard.type("abc");
    await sleep(SETTLE_MS / 3);
    await closeSpotlight(e.page);
  }
  await sleep(SETTLE_MS);
  const after = await rendererCounters(e.page);
  recordLeaks(t, base, after);
  const diag = (await p10RendererDiag(e.page)).spotlight;
  recordP10Perf(t, "spotlight.inflight", diag.inflight, 0, { hard: true });
  recordP10Perf(t, "spotlight.subscriptions", diag.subscriptions - baseSubs, 0, { hard: true, measured: { baseline: baseSubs } });
  evidence(t, { cycles: SPOTLIGHT_CYCLES, openSamples: opens.length, lost });
});

// ---------------------------------------------------------------- rich markdown

test("rich-thread-open-close-20", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "rich-thread-open-close-20";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const threadId = seedRichThread(e0.dataDir, e0.projectId, RICH_THREAD_TURNS);
  const e = await relaunched(e0);
  const outsideRoot = () =>
    e.page.evaluate(() => ({
      children: Array.from(document.body.children).filter((c) => c.id !== "root" && c.tagName !== "SCRIPT").length,
      mermaid: Array.from(document.querySelectorAll('[id^="am-mermaid"], [id^="dam-mermaid"]')).filter((n) => !document.getElementById("root")!.contains(n)).length,
    }));
  const panel0 = await openById(e.page, threadId);
  await expect(panel0.getByTestId("message-assistant").last()).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyW");
  await sleep(SETTLE_MS);
  const base = await rendererCounters(e.page);
  const baseOutside = await outsideRoot();
  for (let i = 0; i < RICH_CYCLES; i++) {
    const panel = await openById(e.page, threadId);
    await expect(panel.getByTestId("message-assistant").last()).toBeVisible({ timeout: UI_MS });
    await scrollChatTo(panel, (i % 4) / 4);
    await sleep(SETTLE_MS);
    await e.page.keyboard.press("Meta+KeyW");
  }
  await sleep(SETTLE_MS * 3);
  const after = await rendererCounters(e.page);
  const outside = await outsideRoot();
  recordLeaks(t, base, after);
  recordP10Perf(t, "MERMAID_ORPHAN_NODES", Math.max(0, outside.children - baseOutside.children) + outside.mermaid, MERMAID_ORPHAN_NODES, { hard: true, measured: { baseline: baseOutside, after: outside } });
  evidence(t, { cycles: RICH_CYCLES, turns: RICH_THREAD_TURNS, outside });
});

test("perf-rich-thread", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-rich-thread";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const threadId = seedRichThread(e0.dataDir, e0.projectId, RICH_THREAD_TURNS);
  const e = await relaunched(e0);
  // Mermaid render time (informational): pending → rendered per block.
  await e.page.evaluate(() => {
    const w = window as unknown as { __amMer?: { since: Map<Element, number>; samples: number[] } };
    const s = { since: new Map<Element, number>(), samples: [] as number[] };
    w.__amMer = s;
    new MutationObserver(() => {
      for (const el of Array.from(document.querySelectorAll('[data-testid="md-mermaid"]'))) {
        const state = el.getAttribute("data-state");
        if (state === "pending" && !s.since.has(el)) s.since.set(el, performance.now());
        if (state === "rendered" && s.since.has(el)) {
          s.samples.push(performance.now() - s.since.get(el)!);
          s.since.delete(el);
        }
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
  });
  const opens: number[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    const t0 = await e.page.evaluate(() => performance.now());
    await e.page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).first().click();
    const panel = panelOf(e.page, threadId);
    await expect(panel.getByTestId("message-assistant").last()).toBeVisible({ timeout: UI_MS });
    const t1 = await e.page.evaluate(() => new Promise<number>((res) => requestAnimationFrame(() => res(performance.now()))));
    opens.push(t1 - t0);
    await scrollChatToBottom(panel);
    await sleep(SETTLE_MS * 2);
    await e.page.keyboard.press("Meta+KeyW");
    await sleep(SETTLE_MS);
  }
  const mermaid = await e.page.evaluate(() => (window as unknown as { __amMer: { samples: number[] } }).__amMer.samples);
  recordP10Perf(t, "RICH_THREAD_OPEN_MS", median(opens), RICH_THREAD_OPEN_MS, { measured: { rounds: opens } });
  recordP10Perf(t, "MERMAID_RENDER_P95_MS", mermaid.length === 0 ? null : percentile(mermaid, 95), null, { informational: true, measured: { samples: mermaid.length } });
  evidence(t, { rounds: opens.length, openMedianMs: median(opens), mermaidSamples: mermaid.length });
});

test("perf-rich-four-streams", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-rich-four-streams";
  const e = await setupP10(tr);
  const longTasks: number[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    const threads = [];
    for (let i = 0; i < 4; i++) threads.push(await createThread(e.page, e.projectId, `Stream ${r}-${i}`));
    // Four panels: open each thread, splitting right after the first three.
    for (const [i, th] of threads.entries()) {
      await openById(e.page, th.id);
      if (i < threads.length - 1) await e.page.keyboard.press("Meta+Backslash");
    }
    const cdp = await openCdp(e.page);
    await startFrameProbe(e.page, cdp);
    const turnIds = await Promise.all(threads.map(async (th) => ({ th, turnId: (await rawSend(e.page, th.id, "md-stream go")) })));
    for (const { th, turnId } of turnIds) await waitTurnEnd(e.dataDir, th.id, turnId, 120_000);
    const frames = await stopFrameProbe(e.page);
    longTasks.push(frames.longTasks50);
    await cdp.detach().catch(() => undefined);
    for (let i = 0; i < 8; i++) await e.page.keyboard.press("Meta+KeyW");
  }
  recordP10Perf(t, "RICH_FOUR_STREAMS_LONG_TASKS50", median(longTasks), RICH_FOUR_STREAMS_LONG_TASKS50, { measured: { rounds: longTasks } });
  evidence(t, { rounds: longTasks });
});

async function rawSend(page: Page, threadId: string, text: string): Promise<string> {
  const { sendRpc } = await import("./helpers/phase9");
  return sendRpc(page, threadId, text);
}

// ---------------------------------------------------------------- motion

test("motion-frames", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "motion-frames";
  const e = await setupP10(tr);
  const a = await createThread(e.page, e.projectId, "Frames A");
  const b = await createThread(e.page, e.projectId, "Frames B");
  const pa = await openById(e.page, a.id);
  await openById(e.page, b.id);
  const cardTitle = `Frames card ${uid()}`;
  await rpcCard(e.page, e.projectId, cardTitle);
  await e.page.keyboard.press("Meta+KeyB");
  await expect(e.page.locator('[data-testid="board-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  const cdp = await openCdp(e.page);
  await startFrameProbe(e.page, cdp);
  for (let i = 0; i < MOTION_FRAME_ROUNDS; i++) {
    await openSpotlight(e.page);
    await closeSpotlight(e.page);
    await e.page.locator('[data-testid="dock-tab"][data-kind="board"]').first().click();
    await e.page.locator('[data-testid="board-card"]').filter({ hasText: cardTitle }).getByTestId("board-card-handle").click();
    await expect(e.page.getByTestId("card-drawer")).toBeVisible({ timeout: UI_MS });
    await e.page.getByTestId("drawer-close").click();
    await e.page.locator(`[data-testid="dock-tab"][data-thread-id="${a.id}"]`).click();
    await pa.getByTestId("chat-menu").click();
    await e.page.keyboard.press("Escape");
    await e.page.locator(`[data-testid="dock-tab"][data-thread-id="${b.id}"]`).click();
  }
  const frames = await stopFrameProbe(e.page);
  recordP10Perf(t, "TRANSITION_DROPPED_FRAME_PCT", frames.droppedFramePct, TRANSITION_DROPPED_FRAME_PCT, { measured: { frames: frames.frames } });
  recordP10Perf(t, "TRANSITION_LONG_TASKS50", frames.longTasks50, TRANSITION_LONG_TASKS50);
  evidence(t, { rounds: MOTION_FRAME_ROUNDS, droppedPct: frames.droppedFramePct, longTasks50: frames.longTasks50 });
});

// ---------------------------------------------------------------- turn rail

async function longThreadEnv(): Promise<{ e: P10Env; threadId: string; turnIds: string[] }> {
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const { threadId } = seedLongThread(e0.dataDir, { ...LONG_THREAD_SEED, projectId: e0.projectId });
  const turnIds = withDb(e0.dataDir, (db) =>
    (db.prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'user-message' ORDER BY seq").all(threadId) as { t: string }[]).map((r) => r.t),
  );
  return { e: await relaunched(e0), threadId, turnIds };
}

test("perf-turn-rail-500", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-turn-rail-500";
  const { e, threadId, turnIds } = await longThreadEnv();
  // Mount time, median of 5 opens.
  const mounts: number[] = [];
  for (let r = 0; r < TURN_RAIL_ROUNDS; r++) {
    const before = mountCount((await railCounters(e.page)).mountMs);
    const panel = await openById(e.page, threadId);
    await expect(panel.getByTestId("turn-rail")).toBeVisible({ timeout: UI_MS });
    await expect.poll(async () => mountCount((await railCounters(e.page)).mountMs), { timeout: UI_MS }).toBeGreaterThan(before);
    const m = (await railCounters(e.page)).mountMs;
    const last = typeof m === "object" && m !== null && "lastMs" in m ? (m as unknown as { lastMs: number }).lastMs : mountSample(m);
    if (last !== null) mounts.push(last);
    await e.page.keyboard.press("Meta+KeyW");
  }
  recordP10Perf(t, "TURN_RAIL_MOUNT_MS", mounts.length === 0 ? null : median(mounts), TURN_RAIL_MOUNT_MS, { measured: { samples: mounts } });
  // Scroll end to end: no tick re-renders; dropped frames.
  const panel = await openById(e.page, threadId);
  await scrollChatToBottom(panel);
  await sleep(SETTLE_MS);
  const rendersBefore = (await railCounters(e.page)).tickRenders;
  const cdp = await openCdp(e.page);
  await startFrameProbe(e.page, cdp);
  for (let i = 40; i >= 0; i--) {
    await scrollChatTo(panel, i / 40);
    await sleep(30);
  }
  for (let i = 0; i <= 40; i++) {
    await scrollChatTo(panel, i / 40);
    await sleep(30);
  }
  const frames = await stopFrameProbe(e.page);
  const rendersAfter = (await railCounters(e.page)).tickRenders;
  recordP10Perf(t, "TURN_RAIL_SCROLL_TICK_RENDERS", rendersAfter - rendersBefore, TURN_RAIL_SCROLL_TICK_RENDERS, { hard: true });
  recordP10Perf(t, "TURN_RAIL_SCROLL_DROPPED_FRAME_PCT", frames.droppedFramePct, TURN_RAIL_SCROLL_DROPPED_FRAME_PCT);
  // Hover → preview painted, minus the open delay, median of 10.
  await e.page.evaluate(() => {
    const w = window as unknown as { __amHov?: { enter: number; samples: number[] } };
    const s = { enter: 0, samples: [] as number[] };
    w.__amHov = s;
    document.addEventListener("pointerenter", (ev) => {
      if ((ev.target as Element)?.getAttribute?.("data-testid") === "turn-rail-tick") s.enter = ev.timeStamp;
    }, true);
    new MutationObserver(() => {
      if (s.enter === 0 || document.querySelector('[data-testid="turn-rail-preview"][data-state="open"]') === null) return;
      const enter = s.enter;
      s.enter = 0;
      requestAnimationFrame((ft) => s.samples.push(ft - enter));
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
  });
  for (let i = 0; i < TURN_RAIL_HOVER_ROUNDS; i++) {
    await tickOf(panel, turnIds[turnIds.length - 2 - (i % 5)]!).hover();
    await expect(openPreview(e.page)).toBeVisible({ timeout: UI_MS });
    await e.page.mouse.move(5, 5);
    await expect(openPreview(e.page)).toHaveCount(0, { timeout: UI_MS });
  }
  const hovers = await e.page.evaluate(() => (window as unknown as { __amHov: { samples: number[] } }).__amHov.samples);
  recordP10Perf(t, "TURN_RAIL_HOVER_PREVIEW_MS", hovers.length === 0 ? null : median(hovers) - TURN_RAIL_HOVER_OPEN_MS, TURN_RAIL_HOVER_PREVIEW_MS, { measured: { samples: hovers.length } });
  // Click tick 3 at the bottom → turn-revealed in view, reduced motion (instant scroll), median of 5.
  await setReducedMotion(e.page, true);
  const reveals: number[] = [];
  for (let r = 0; r < TURN_RAIL_ROUNDS; r++) {
    await scrollChatToBottom(panel);
    await sleep(SETTLE_MS * 2);
    const ms = await tickOf(panel, turnIds[2]!).evaluate(
      (tick) =>
        new Promise<number>((resolve) => {
          const t0 = performance.now();
          (tick as HTMLElement).click();
          const check = () => {
            const el = document.querySelector('[data-testid="turn-revealed"]');
            const r = el?.getBoundingClientRect();
            if (r && r.bottom > 0 && r.top < window.innerHeight) resolve(performance.now() - t0);
            else requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        }),
    );
    reveals.push(ms);
    await sleep(1_400);
  }
  recordP10Perf(t, "TURN_RAIL_CLICK_REVEAL_MS", median(reveals), TURN_RAIL_CLICK_REVEAL_MS, { measured: { rounds: reveals } });
  evidence(t, { turns: turnIds.length, mounts: mounts.length, tickRendersOnScroll: rendersAfter - rendersBefore, hovers: hovers.length, reveals: reveals.length });
});

test("turn-rail-open-close-20", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "turn-rail-open-close-20";
  const { e, threadId, turnIds } = await longThreadEnv();
  const warm = await openById(e.page, threadId);
  await expect(warm.getByTestId("turn-rail")).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyW");
  await sleep(SETTLE_MS);
  const base = await rendererCounters(e.page);
  const baseRail = await railCounters(e.page);
  for (let i = 0; i < TURN_RAIL_CYCLES; i++) {
    const panel = await openById(e.page, threadId);
    await expect(panel.getByTestId("turn-rail")).toBeVisible({ timeout: UI_MS });
    for (let k = 0; k < 5; k++) {
      await tickOf(panel, turnIds[turnIds.length - 2 - k]!).hover();
      await sleep(TURN_RAIL_HOVER_OPEN_MS / 2);
    }
    await tickOf(panel, turnIds[turnIds.length - 3]!).click();
    await e.page.mouse.move(5, 5);
    await e.page.keyboard.press("Meta+KeyW");
  }
  await sleep(SETTLE_MS * 2);
  const after = await rendererCounters(e.page);
  const rail = await railCounters(e.page);
  recordLeaks(t, base, after);
  recordP10Perf(t, "turnRail.subscriptions", rail.subscriptions - baseRail.subscriptions, 0, { hard: true, measured: { baseline: baseRail.subscriptions } });
  recordP10Perf(t, "turnRail.observers", rail.observers - baseRail.observers, 0, { hard: true, measured: { baseline: baseRail.observers } });
  evidence(t, { cycles: TURN_RAIL_CYCLES, subscriptions: rail.subscriptions, observers: rail.observers });
});

// ---------------------------------------------------------------- MCP share (T13)

test("perf-mcp-share", async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-mcp-share";
  const h = homeOf(tr);
  writeSharedMcp(h.home, fakeClaudeJson());
  const e = await setupP10(tr, {}, h);
  const r = await (await import("./helpers/observe")).rawRpc(e.page, "CreateAccount", { kind: "claude", name: "Perf", shareSetup: false });
  if (!r.ok) throw new Error(`CreateAccount failed: ${r.tag}`);
  const accountId = (r.value as { id: string }).id;
  const thread = await createThread(e.page, e.projectId, "MCP perf", { accountId });
  // Warm: the file is unchanged, so every resolve after the first is a stat only.
  await mcpEchoTurn(e, thread.id);
  const before = await mcpShareDiag(e.page);
  for (let i = 0; i < MCP_WARM_TURNS; i++) await mcpEchoTurn(e, thread.id);
  const warm = await mcpShareDiag(e.page);
  expect(warm.fileReads, "an unchanged file was read again").toBe(before.fileReads);
  recordP10Perf(t, "MCP_SHARE_RESOLVE_WARM_P95_MS", warm.resolveMs.p95Ms, MCP_SHARE_RESOLVE_WARM_P95_MS, { measured: { turns: MCP_WARM_TURNS, samples: warm.resolveMs.count } });
  // Parse: an 8 MB file holding 40 servers (a big `projects` map), first resolve.
  const servers: Record<string, unknown> = {};
  for (let i = 0; i < MCP_PARSE_SERVERS; i++) servers[`server${String(i).padStart(2, "0")}`] = { command: "/bin/echo", args: [String(i)] };
  const projects: Record<string, unknown> = {};
  const entry = JSON.stringify({ history: ["x".repeat(900)] });
  const count = Math.ceil(MCP_PARSE_FILE_BYTES / (entry.length + 40));
  for (let i = 0; i < count; i++) projects[`/scratch/project-${i}`] = JSON.parse(entry);
  writeSharedMcp(h.home, { projects, mcpServers: servers });
  const beforeParse = await mcpShareDiag(e.page);
  const echo = await mcpEchoTurn(e, thread.id);
  expect(echo?.names.length).toBe(MCP_PARSE_SERVERS);
  const afterParse = await mcpShareDiag(e.page);
  const parseMs = afterParse.resolveMs.maxMs;
  recordP10Perf(t, "MCP_SHARE_PARSE_MS", parseMs, MCP_SHARE_PARSE_MS, { measured: { fileBytes: MCP_PARSE_FILE_BYTES, servers: MCP_PARSE_SERVERS, readsDelta: afterParse.fileReads - beforeParse.fileReads, note: "resolveMs.maxMs after the first resolve of the big file" } });
  evidence(t, { warmTurns: MCP_WARM_TURNS, warmP95Ms: warm.resolveMs.p95Ms, parseMs, home: join("<scratch>", "home") });
});
