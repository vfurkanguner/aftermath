// Phase 10 perf and leak tests (Task 5, run alone in Task 6/10: workers 1, medians of ≥ 3 rounds,
// H never relaxed). Every metric goes to `e2e/artifacts/phase-10/perf.json` through `mergePerf`.
// Same safety rules as phase-10.spec.ts (scratch home, scripted agent, account-CLI stand-in).
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { LARGE_REPO_FILES, makeLargeRepo, threadIdsTitled, WORKTREE_CHAT_FIRST_TURN_MS } from "./helpers/worktree-chat";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { PERF_TAG } from "./helpers/report";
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
  FILE_INDEX_TTL_MS,
  homeOf,
  relaunchP10,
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
  TURN_RAIL_OVERSCAN,
  listenerBreakdown,
  TURN_RAIL_PITCH_PX,
  TURN_RAIL_SCROLL_TICK_RENDERS,
  draftPanel,
  UI_MS,
  waitIndexed,
  waitTurnEnd,
  addProjectRpc,
  storedEvents,
  withDb,
  type P10Env,
} from "./helpers/phase10";
import { loadCorpus, type Corpus } from "./helpers/markdown";
import { seedLongThread, LONG_THREAD_SEED } from "./helpers/seed";
import { closeSpotlight, openSpotlight, SPOTLIGHT_KEY, spotlightInput, spotlightOpen } from "./helpers/spotlight";
import { hoverTick, leaveRail, mountCount, openPreview, rail, railCounters, scrollRailTo, TICK_POINT, tickOf } from "./helpers/turn-rail";
import { newChatIn, projectTileById } from "./helpers/project";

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

test("perf-spotlight-10k", { tag: PERF_TAG }, async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-spotlight-10k";
  const { e, corpus } = await corpusEnv();
  await waitIndexed(e.page, 180_000);
  // File index refresh of the 20k-path repo, median of 3 rounds (review I5): each round's first file
  // query after the TTL expired refreshes; its server `tookMs` holds the refresh.
  const refreshes: number[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    if (r > 0) await sleep(FILE_INDEX_TTL_MS + SETTLE_MS);
    const before = (await p10Diag(e.page)).search.fileRefreshMs.count;
    const took = (await search(e.page, "src", { kinds: ["file"], projectId: corpus.projectIds[0]! })).tookMs;
    expect((await p10Diag(e.page)).search.fileRefreshMs.count, `round ${r} refreshed the file index`).toBe(before + 1);
    refreshes.push(took);
  }
  recordP10Perf(t, "FILE_INDEX_REFRESH_MAX_MS", median(refreshes), FILE_INDEX_REFRESH_MAX_MS, { measured: { paths: 20_000, rounds: refreshes, diagMaxMs: (await p10Diag(e.page)).search.fileRefreshMs.maxMs } });
  // Three rounds of the 40 queries (review I5). Per query:
  // - typing: each character typed, keydown → next frame (the frame probe);
  // - key → results (review I3): the list is first emptied (the empty query has no server group
  //   and nothing is in flight), then the final character is typed; the sample ends at the first
  //   frame whose server-group marks hold the query's LAST token, so no earlier reply can count;
  // - the server's `tookMs` of exactly these 40 queries (review M13: not the cumulative counter).
  await openSpotlight(e.page);
  await e.page.evaluate(() => {
    const w = window as unknown as { __amKr?: { expect: string; down: number; results: number[] } };
    const s = { expect: "", down: 0, results: [] as number[] };
    w.__amKr = s;
    // The `input` event of the one-step fill (capture, on window: before React's handler).
    window.addEventListener("input", (ev) => (s.down = ev.timeStamp), true);
    const root = document.querySelector('[data-testid="spotlight"]')!;
    new MutationObserver(() => {
      if (s.expect === "") return;
      const marks = Array.from(root.querySelectorAll('[data-testid^="spotlight-group-"]:not([data-testid="spotlight-group-command"]):not([data-testid="spotlight-group-recent"]):not([data-testid="spotlight-group-bookmarks"]) mark'));
      if (marks.some((m) => (m.textContent ?? "").toLowerCase().startsWith(s.expect))) {
        const down = s.down;
        s.expect = "";
        requestAnimationFrame((ft) => s.results.push(ft - down));
      }
    }).observe(root, { subtree: true, childList: true, characterData: true });
  });
  const serverRows = e.page.locator('[data-testid^="spotlight-group-"]:not([data-testid="spotlight-group-command"]):not([data-testid="spotlight-group-recent"]):not([data-testid="spotlight-group-bookmarks"]) [data-testid="spotlight-item"]');
  const rounds: { typingP95: number | null; keyToResultsP95: number | null; tookP95: number; samples: number }[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    await e.page.evaluate(() => ((window as unknown as { __amKr: { results: number[] } }).__amKr.results = []));
    const cdp = await openCdp(e.page);
    await startFrameProbe(e.page, cdp);
    const tooks: number[] = [];
    for (const q of corpus.queries) {
      const last = q.split(" ").at(-1)!.toLowerCase();
      const emptied = async () => {
        await spotlightInput(e.page).fill("");
        await expect(serverRows).toHaveCount(0, { timeout: UI_MS });
        await expect.poll(async () => (await p10RendererDiag(e.page)).spotlight.inflight, { timeout: UI_MS }).toBe(0);
      };
      // Typing latency: the query typed character by character while replies arrive.
      await emptied();
      for (const ch of q) {
        await e.page.keyboard.type(ch);
        await sleep(KEY_GAP_MS);
      }
      // Key → results: from an empty list, the whole query lands in one input event; the sample
      // starts at that event and ends at the first frame showing marks of the query's last token.
      await emptied();
      await e.page.evaluate((tok) => ((window as unknown as { __amKr: { expect: string } }).__amKr.expect = tok), last);
      await spotlightInput(e.page).fill(q);
      await expect.poll(() => e.page.evaluate(() => (window as unknown as { __amKr: { expect: string } }).__amKr.expect), { timeout: UI_MS }).toBe("");
      tooks.push((await search(e.page, q)).tookMs);
    }
    const frames = await stopFrameProbe(e.page);
    await cdp.detach().catch(() => undefined);
    const keyToResults = await e.page.evaluate(() => (window as unknown as { __amKr: { results: number[] } }).__amKr.results);
    rounds.push({ typingP95: frames.keyToFrameP95Ms, keyToResultsP95: keyToResults.length === 0 ? null : percentile(keyToResults, 95), tookP95: percentile(tooks, 95), samples: keyToResults.length });
  }
  const med = (pick: (x: (typeof rounds)[number]) => number | null): number | null => {
    const xs = rounds.map(pick).filter((x): x is number => x !== null);
    return xs.length === rounds.length ? median(xs) : null;
  };
  recordP10Perf(t, "SPOTLIGHT_TYPING_P95_MS", med((x) => x.typingP95), SPOTLIGHT_TYPING_P95_MS, { hard: true, measured: { rounds } });
  recordP10Perf(t, "SPOTLIGHT_KEY_TO_RESULTS_P95_MS", med((x) => x.keyToResultsP95), SPOTLIGHT_KEY_TO_RESULTS_P95_MS, { measured: { rounds } });
  const queryMs = (await p10Diag(e.page)).search.queryMs;
  recordP10Perf(t, "SEARCH_SERVER_QUERY_P95_MS", med((x) => x.tookP95), SEARCH_SERVER_QUERY_P95_MS, { measured: { queries: corpus.queries.length, rounds, cumulativeCounterP95Ms: queryMs.p95Ms } });
  await screenshot(e.page, t, "results");
  evidence(t, { turns: corpus.turns, queries: corpus.queries.length, rounds: rounds.length });
});

test("search-backfill-10k", { tag: PERF_TAG }, async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "search-backfill-10k";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const corpus = seedSearchCorpus10k(e0.dataDir);
  // Review I5: three rounds, each on its own copy of the seeded database downgraded to 0009, in its
  // own scratch home; each round's server is fresh, so its chunk timing holds that round only.
  const rounds: { migrationMs: number; upgradeBootMs: number; migratedBootMs: number; chunkP95Ms: number; chunks: number }[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    const h = homeOf(tr);
    mkdirSync(h.dataDir, { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = join(e0.dataDir, `aftermath.db${suffix}`);
      if (existsSync(src)) copyFileSync(src, join(h.dataDir, `aftermath.db${suffix}`));
    }
    downgradeTo0009(h.dataDir);
    const up = await launchTracked(tr, h);
    const upgradeBootMs = (await serverStartedAt(up.page)) - up.launchedAt;
    await waitIndexed(up.page, 180_000);
    const chunk = (await p10Diag(up.page)).search.chunkMs;
    await up.app.close();
    tr.apps.splice(tr.apps.indexOf(up), 1);
    const again = await launchTracked(tr, h);
    const migratedBootMs = (await serverStartedAt(again.page)) - again.launchedAt;
    await again.app.close();
    tr.apps.splice(tr.apps.indexOf(again), 1);
    rounds.push({ migrationMs: Math.max(0, upgradeBootMs - migratedBootMs), upgradeBootMs, migratedBootMs, chunkP95Ms: chunk.p95Ms, chunks: chunk.count });
  }
  const migrationMs = median(rounds.map((x) => x.migrationMs));
  const chunkP95Ms = median(rounds.map((x) => x.chunkP95Ms));
  recordP10Perf(t, "SEARCH_MIGRATION_10K_MAX_MS", migrationMs, SEARCH_MIGRATION_10K_MAX_MS, { measured: { rounds, method: "boot with the migration minus the next boot of the same copy" } });
  recordP10Perf(t, "SEARCH_INDEX_CHUNK_P95_MS", chunkP95Ms, SEARCH_INDEX_CHUNK_P95_MS, { measured: { rounds } });
  evidence(t, { turns: corpus.turns, rounds: rounds.length, migrationMs, chunkP95Ms });
});

test("search-freshness", { tag: PERF_TAG }, async () => {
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

test("spotlight-open-close-50", { tag: PERF_TAG }, async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "spotlight-open-close-50";
  const e = await setupP10(tr);
  await createThread(e.page, e.projectId, "abc thread");
  // Warm once (open, close), exactly as before T6: the open-time and first-key rounds below run
  // on that cold path, never after the leak warm-up.
  await openSpotlight(e.page);
  await closeSpotlight(e.page);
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
  // Review I4: the characters of "abc" missing from the input in order (a greedy subsequence
  // match, so extra or duplicated characters never hide a loss and the count is never negative).
  const typed = "abc";
  const lostOf = (value: string): number => {
    let matched = 0;
    for (const ch of value) if (matched < typed.length && ch === typed[matched]) matched++;
    return typed.length - matched;
  };
  let lost = 0;
  const values: string[] = [];
  for (let i = 0; i < SPOTLIGHT_OPEN_ROUNDS; i++) {
    await e.page.keyboard.press(SPOTLIGHT_KEY);
    await e.page.keyboard.type(typed);
    await expect(spotlightOpen(e.page)).toBeVisible({ timeout: UI_MS });
    const value = await spotlightInput(e.page).inputValue();
    values.push(value);
    lost = Math.max(lost, lostOf(value));
    expect.soft(value, `round ${i}: the input holds exactly what was typed`).toBe(typed);
    await closeSpotlight(e.page);
  }
  const opens = await e.page.evaluate(() => (window as unknown as { __amOpen: { samples: number[] } }).__amOpen.samples);
  recordP10Perf(t, "SPOTLIGHT_OPEN_MS", opens.length === 0 ? null : median(opens), SPOTLIGHT_OPEN_MS, { measured: { samples: opens.length } });
  recordP10Perf(t, "SPOTLIGHT_FIRST_KEY_LOST", lost, SPOTLIGHT_FIRST_KEY_LOST, { hard: true, measured: { roundsNotExact: values.filter((v) => v !== typed).length } });
  // The leak window: warm with as many full cycles as are measured, then the baseline, then the
  // measured cycles. T6's probe: the GC'd heap climbs ~15 MB over the first ~25 open/close cycles
  // (bare or typed alike: the JIT's optimized code and its caches), then stays flat from 25 to 100.
  // A per-cycle leak above LEAK_HEAP_SLACK_BYTES / SPOTLIGHT_CYCLES still fails; only growth that
  // stops within the warm-up is left out. (Phase 4b's soak warms up for a fixed WARMUP.cycles = 5,
  // not for the measured count; the longer warm-up here comes from the probe, not from 4b.)
  const spotlightCycle = async (): Promise<void> => {
    await openSpotlight(e.page);
    await e.page.keyboard.type("abc");
    await sleep(SETTLE_MS / 3);
    await closeSpotlight(e.page);
  };
  for (let i = 0; i < SPOTLIGHT_CYCLES; i++) await spotlightCycle();
  await sleep(SETTLE_MS);
  const base = await rendererCounters(e.page);
  const baseSubs = (await p10RendererDiag(e.page)).spotlight.subscriptions;
  for (let i = 0; i < SPOTLIGHT_CYCLES; i++) await spotlightCycle();
  await sleep(SETTLE_MS);
  const after = await rendererCounters(e.page);
  recordLeaks(t, base, after);
  const diag = (await p10RendererDiag(e.page)).spotlight;
  recordP10Perf(t, "spotlight.inflight", diag.inflight, 0, { hard: true });
  recordP10Perf(t, "spotlight.subscriptions", diag.subscriptions - baseSubs, 0, { hard: true, measured: { baseline: baseSubs } });
  evidence(t, { cycles: SPOTLIGHT_CYCLES, openSamples: opens.length, lost });
});

// ---------------------------------------------------------------- rich markdown

test("rich-thread-open-close-20", { tag: PERF_TAG }, async () => {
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
  const richCycle = async (i: number): Promise<void> => {
    const panel = await openById(e.page, threadId);
    await expect(panel.getByTestId("message-assistant").last()).toBeVisible({ timeout: UI_MS });
    await scrollChatTo(panel, (i % 4) / 4);
    await sleep(SETTLE_MS);
    await e.page.keyboard.press("Meta+KeyW");
  };
  // Warm with as many cycles as are measured, then the baseline. T6 round-1 probe (GC'd heap every
  // 5 cycles over 60): 15.6 MB at the first close, 34.4 at 5, 41.1 at 10, then 41.3 → 42.2 MB
  // from 15 to 60 (~0.02 MB a cycle) with listeners and nodes flat from cycle 5. The lazy chunks,
  // diagrams and formulas the cycles reach load by cycle 10; RICH_CYCLES of warm-up is past that.
  for (let i = 0; i < RICH_CYCLES; i++) await richCycle(i);
  await sleep(SETTLE_MS);
  const base = await rendererCounters(e.page);
  const baseOutside = await outsideRoot();
  for (let i = 0; i < RICH_CYCLES; i++) await richCycle(i);
  await sleep(SETTLE_MS * 3);
  const after = await rendererCounters(e.page);
  const outside = await outsideRoot();
  recordLeaks(t, base, after);
  recordP10Perf(t, "MERMAID_ORPHAN_NODES", Math.max(0, outside.children - baseOutside.children) + outside.mermaid, MERMAID_ORPHAN_NODES, { hard: true, measured: { baseline: baseOutside, after: outside } });
  evidence(t, { cycles: RICH_CYCLES, turns: RICH_THREAD_TURNS, outside });
});

test("perf-rich-thread", { tag: PERF_TAG }, async () => {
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

test("perf-rich-four-streams", { tag: PERF_TAG }, async () => {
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

test("motion-frames", { tag: PERF_TAG }, async () => {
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
  // Review I5: three windows of the 20 cycles; the medians are judged.
  const windows: { droppedPct: number | null; longTasks50: number; frames: number }[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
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
    await cdp.detach().catch(() => undefined);
    windows.push({ droppedPct: frames.droppedFramePct, longTasks50: frames.longTasks50, frames: frames.frames });
  }
  const dropped = windows.every((w) => w.droppedPct !== null) ? median(windows.map((w) => w.droppedPct!)) : null;
  const longTasks = median(windows.map((w) => w.longTasks50));
  recordP10Perf(t, "TRANSITION_DROPPED_FRAME_PCT", dropped, TRANSITION_DROPPED_FRAME_PCT, { measured: { windows } });
  recordP10Perf(t, "TRANSITION_LONG_TASKS50", longTasks, TRANSITION_LONG_TASKS50, { measured: { windows } });
  evidence(t, { rounds: PERF_ROUNDS, cyclesPerRound: MOTION_FRAME_ROUNDS, droppedPct: dropped, longTasks50: longTasks });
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

test("perf-turn-rail-500", { tag: PERF_TAG }, async () => {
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
    // Review M14: the open's own sample (`lastMs`); a reader without it is "not measured", never a cumulative p50.
    const m = (await railCounters(e.page)).mountMs;
    const last = typeof m === "object" && m !== null && typeof (m as { lastMs?: unknown }).lastMs === "number" ? (m as unknown as { lastMs: number }).lastMs : null;
    if (last !== null) mounts.push(last);
    await e.page.keyboard.press("Meta+KeyW");
  }
  recordP10Perf(t, "TURN_RAIL_MOUNT_MS", mounts.length === TURN_RAIL_ROUNDS ? median(mounts) : null, TURN_RAIL_MOUNT_MS, { measured: { samples: mounts } });
  // Scroll end to end, three rounds (review I5): no tick re-renders (summed); dropped frames (median).
  const panel = await openById(e.page, threadId);
  await scrollChatToBottom(panel);
  await sleep(SETTLE_MS);
  let tickRenders = 0;
  const droppedRounds: (number | null)[] = [];
  // Review I3: the ticks a round may mount. A round sweeps the rail end to end and back, so every
  // tick can enter the window once each way, plus the two windows it starts and ends in. Remount
  // churn (an unstable key, a parent remounting the window per step) mounts far more.
  const railRows = await rail(panel).evaluate((nav, pitch) => Math.ceil(nav.clientHeight / pitch) + 1, TURN_RAIL_PITCH_PX);
  const mountsBound = 2 * turnIds.length + 2 * (railRows + 2 * TURN_RAIL_OVERSCAN);
  const mountRounds: number[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    const rendersBefore = (await railCounters(e.page)).tickRenders;
    const mountsBefore = (await railCounters(e.page)).tickMounts;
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
    await cdp.detach().catch(() => undefined);
    tickRenders += (await railCounters(e.page)).tickRenders - rendersBefore;
    mountRounds.push((await railCounters(e.page)).tickMounts - mountsBefore);
    droppedRounds.push(frames.droppedFramePct);
  }
  recordP10Perf(t, "TURN_RAIL_SCROLL_TICK_RENDERS", tickRenders, TURN_RAIL_SCROLL_TICK_RENDERS, { hard: true, measured: { rounds: PERF_ROUNDS } });
  recordP10Perf(t, "TURN_RAIL_SCROLL_TICK_MOUNTS", Math.max(...mountRounds), mountsBound, { hard: true, measured: { rounds: mountRounds, railRows, overscan: TURN_RAIL_OVERSCAN, turns: turnIds.length } });
  recordP10Perf(t, "TURN_RAIL_SCROLL_DROPPED_FRAME_PCT", droppedRounds.every((x) => x !== null) ? median(droppedRounds as number[]) : null, TURN_RAIL_SCROLL_DROPPED_FRAME_PCT, { measured: { rounds: droppedRounds } });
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
    await tickOf(panel, turnIds[turnIds.length - 2 - (i % 5)]!).hover({ position: TICK_POINT });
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
    // P10-R23: tick 3 is mounted once the rail is scrolled to it (outside the measured click).
    const far = await scrollRailTo(panel, 2);
    const ms = await far.evaluate(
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
  evidence(t, { turns: turnIds.length, mounts: mounts.length, tickRendersOnScroll: tickRenders, hovers: hovers.length, reveals: reveals.length });
});

test("turn-rail-open-close-20", { tag: PERF_TAG }, async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "turn-rail-open-close-20";
  const { e, threadId, turnIds } = await longThreadEnv();
  const railCycle = async (): Promise<void> => {
    const panel = await openById(e.page, threadId);
    await expect(panel.getByTestId("turn-rail")).toBeVisible({ timeout: UI_MS });
    for (let k = 0; k < 5; k++) {
      await tickOf(panel, turnIds[turnIds.length - 2 - k]!).hover({ position: TICK_POINT });
      await sleep(TURN_RAIL_HOVER_OPEN_MS / 2);
    }
    await tickOf(panel, turnIds[turnIds.length - 3]!).click({ position: TICK_POINT });
    await e.page.mouse.move(5, 5);
    await e.page.keyboard.press("Meta+KeyW");
  };
  // Warm with as many full cycles as are measured, then the baseline. T6 round-1 probe (GC'd heap
  // every 5 cycles over 60): 19.2 MB after the first open/close, 30.3 at 5, 31.1 at 10, then
  // 31.3 → 32.0 MB from 15 to 60 (~0.015 MB a cycle) with listeners and nodes flat from cycle 5;
  // TURN_RAIL_CYCLES of warm-up is past that plateau.
  for (let i = 0; i < TURN_RAIL_CYCLES; i++) await railCycle();
  // The hovers above use half the open delay, so the preview card opens only now and then. Its
  // first open is the app's first portal into <body>, and React then attaches its whole set of
  // delegated listeners to <body>, once for the life of the page (143, seen in 1 of ~25 runs when
  // that first open fell after the baseline). The warm-up opens it once, so that one-time set is
  // counted before the baseline, never as growth.
  {
    const panel = await openById(e.page, threadId);
    await hoverTick(e.page, tickOf(panel, turnIds[turnIds.length - 2]!));
    await leaveRail(e.page);
    await e.page.keyboard.press("Meta+KeyW");
  }
  await sleep(SETTLE_MS);
  const base = await rendererCounters(e.page);
  const baseRail = await railCounters(e.page);
  const baseListeners = await listenerBreakdown(e.page);
  for (let i = 0; i < TURN_RAIL_CYCLES; i++) await railCycle();
  await sleep(SETTLE_MS * 2);
  const after = await rendererCounters(e.page);
  const rail = await railCounters(e.page);
  // Review M1: a listener breach names its source (window/document listener types, non-node
  // event targets) in `turn-rail-open-close-20-listeners.json` before the budget fails.
  if (after.jsEventListeners - base.jsEventListeners > LEAK_LISTENERS_SLACK) {
    evidence(`${t}-listeners`, { slack: after.jsEventListeners - base.jsEventListeners, before: baseListeners, after: await listenerBreakdown(e.page) });
  }
  recordLeaks(t, base, after);
  recordP10Perf(t, "turnRail.subscriptions", rail.subscriptions - baseRail.subscriptions, 0, { hard: true, measured: { baseline: baseRail.subscriptions } });
  recordP10Perf(t, "turnRail.observers", rail.observers - baseRail.observers, 0, { hard: true, measured: { baseline: baseRail.observers } });
  evidence(t, { cycles: TURN_RAIL_CYCLES, subscriptions: rail.subscriptions, observers: rail.observers });
});

// ---------------------------------------------------------------- MCP share (T13)

test("perf-mcp-share", { tag: PERF_TAG }, async () => {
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
  // Review I5: three rounds, each a fresh server (a relaunch: its resolve timing holds that round's
  // samples only) and a rewritten file (a new size and mtime, so the stat cache misses).
  const parses: number[] = [];
  let cur = e;
  for (let r = 0; r < PERF_ROUNDS; r++) {
    writeSharedMcp(h.home, { round: r, projects, mcpServers: servers });
    cur = await relaunchP10(tr, cur);
    const echo = await mcpEchoTurn(cur, thread.id);
    expect(echo?.names.length).toBe(MCP_PARSE_SERVERS);
    parses.push((await mcpShareDiag(cur.page)).resolveMs.maxMs);
  }
  const parseMs = median(parses);
  recordP10Perf(t, "MCP_SHARE_PARSE_MS", parseMs, MCP_SHARE_PARSE_MS, { measured: { fileBytes: MCP_PARSE_FILE_BYTES, servers: MCP_PARSE_SERVERS, rounds: parses, note: "resolveMs.maxMs of a fresh server after its first resolve of the big file" } });
  evidence(t, { warmTurns: MCP_WARM_TURNS, warmP95Ms: warm.resolveMs.p95Ms, parseMs, home: join("<scratch>", "home") });
});

// ---------------------------------------------------------------- worktree chat (T12)

test("perf-worktree-chat", { tag: PERF_TAG }, async () => {
  test.setTimeout(PERF_TEST_MS);
  const t = "perf-worktree-chat";
  const h = homeOf(tr);
  const launched = await launchTracked(tr, h);
  // A 2 000-file committed repo (the demo seed's atlas-web size), git on the scratch git env.
  const repo = makeLargeRepo(LARGE_REPO_FILES);
  tr.cleanups.push(() => rmSync(join(repo, ".."), { recursive: true, force: true }));
  const projectId = await addProjectRpc(launched.page, repo);
  await expect(projectTileById(launched.page, projectId)).toBeAttached({ timeout: UI_MS });
  // Send in a worktree draft → the new thread's `turn-started` persisted; median of 3 rounds.
  const samples: number[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    await newChatIn(launched.page, projectId);
    await launched.page.getByTestId("new-chat-menu").click();
    await launched.page.getByTestId("new-chat-worktree").click();
    const draft = draftPanel(launched.page);
    await expect(draft.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
    const title = `quiet perf worktree ${r} ${uid()}`;
    await draft.getByTestId("composer-input").fill(title);
    const sentAt = Date.now();
    await draft.getByTestId("composer-send").click();
    let threadId: string | undefined;
    await expect.poll(() => (threadId = threadIdsTitled(launched.dataDir, title)[0]) !== undefined, { timeout: 30_000, intervals: [10] }).toBe(true);
    let startedAt: number | null = null;
    await expect
      .poll(
        () => {
          const started = storedEvents(launched.dataDir, threadId!).find((ev) => ev.type === "turn-started");
          startedAt = started === undefined ? null : Date.parse(started.at);
          return startedAt !== null;
        },
        { timeout: 30_000, intervals: [10] },
      )
      .toBe(true);
    samples.push(startedAt! - sentAt);
    await waitTurnEnd(launched.dataDir, threadId!, undefined, 30_000);
  }
  recordP10Perf(t, "WORKTREE_CHAT_FIRST_TURN_MS", median(samples), WORKTREE_CHAT_FIRST_TURN_MS, { measured: { rounds: samples, files: LARGE_REPO_FILES } });
  await screenshot(launched.page, t, "worktree-chat");
  evidence(t, { rounds: samples.length, medianMs: median(samples), files: LARGE_REPO_FILES });
});
