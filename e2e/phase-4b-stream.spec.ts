import { readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { panelOf, press } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { seedMediaRepo } from "./helpers/media";
import {
  LONG_FIXTURE,
  LONG_H2,
  LONG_LI,
  LONG_PRE,
  LONG_TABLES,
  launchPerf,
  serverDiagnostics,
} from "./helpers/perf";
import { FIXTURES_DIR, addProject, makeGitRepo, send } from "./helpers/project";
import { openSteps } from "./helpers/steps";
import { createReporter, PERF_TAG, readBudgetsFile } from "./helpers/report";
import { LONG_THREAD_SEED, onlyProjectId, replyHeading, seedLongThread, turnText } from "./helpers/seed";

/*
 * Task 5 correctness: delta coalescing (server, before persisting) and replay compaction
 * (server, history only) lose, duplicate and reorder nothing. Persisted text is checked
 * against the fixture itself, and rendered text against absolute block counts, so no check
 * here is only two renderings agreeing with each other.
 */

const { screenshot, evidence, record, writeReport } = createReporter("phase-4b");
const here = dirname(fileURLToPath(import.meta.url));
const BASELINE_FILE = resolve(here, "perf/baseline.json");
const ROWS_BUDGET_KEY = "perf-four-streams.rowsPerTurn";
const DB_FILE = "aftermath.db";

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const STREAM_DONE_TIMEOUT_MS = 60_000;
const OPEN_TIMEOUT_MS = 30_000;
const LONG_TEST_TIMEOUT_MS = 120_000;
const SEEDED_TEST_TIMEOUT_MS = 180_000;
/** Stop is clicked this far into a `LONG_FIXTURE` reply, inside a coalescing window. */
const STOP_AFTER_MS = 2_000;
/** A hang step's text shows within this long of `turn-running`, flushed by the window timer. */
const HANG_TEXT_MAX_MS = 500;
/** Compacted replay: at most this many events per seeded turn (user, started, session, text, usage, end). */
const EVENTS_PER_SEEDED_TURN = 6;
const INTERRUPTED_BY_USER = "Stopped";
const HANG_TEXT = "Working on it…";
const INTERLEAVE_FIXTURE = "interleave";
/** Fast text, then the adapter STREAM fails (not `turn-failed`) while the last window is open. */
const CRASH_FIXTURE = "crash-mid-window";
const CRASH_MESSAGE = "Scripted adapter stream crashed mid-reply.";
const CRASH_TAIL = "Closing words: tango zulu.";
const DELTA_TYPES = new Set(["text-delta", "reasoning-delta"]);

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

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

/** A fresh app with one project and its draft, on a data dir this test owns. */
async function withProject(): Promise<{ launched: Launched; page: Page; dataDir: string }> {
  const dataDir = sharedDataDir();
  const launched = await perf({ dataDir });
  await connected(launched.page);
  await addProject(launched, repo());
  return { launched, page: launched.page, dataDir };
}

const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

async function firstThreadId(page: Page): Promise<string> {
  const row = page.getByTestId("thread-row").first();
  await expect(row).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  return (await row.getAttribute("data-thread-id"))!;
}

async function idle(page: Page, timeout = UI_TIMEOUT_MS): Promise<void> {
  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout });
  await expect(page.getByTestId("thread-row").first()).toHaveAttribute("data-status", "idle", { timeout });
}

/** ⌘W the open thread, then click its row again: the view is rebuilt from a fresh replay. */
async function reopen(page: Page, threadId: string): Promise<void> {
  await press(page, "Meta+KeyW");
  await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await rowOf(page, threadId).click();
  await expect(panelOf(page, threadId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
}

/** Quits the app and starts it again on `dataDir`, then shows `threadId`: a replay from an empty client. */
async function relaunchAndOpen(launched: Launched, dataDir: string, threadId: string): Promise<Page> {
  await launched.app.close();
  const { page } = await perf({ dataDir });
  await connected(page);
  if ((await panelOf(page, threadId).count()) === 0) await rowOf(page, threadId).click();
  await expect(panelOf(page, threadId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  return page;
}

type Row = { seq: number; turnId: string; type: string; body: Record<string, unknown> };

/** Every persisted row of the thread's last turn, in seq order (read-only; WAL lets the app run). */
function lastTurnRows(dataDir: string, threadId: string): Row[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const turn = db
      .prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'turn-started' ORDER BY seq DESC LIMIT 1")
      .get(threadId) as { t: string } | undefined;
    if (turn === undefined) return [];
    const rows = db
      .prepare("SELECT seq, turn_id AS turnId, type, body FROM messages WHERE thread_id = ? AND turn_id = ? ORDER BY seq")
      .all(threadId, turn.t) as { seq: number; turnId: string; type: string; body: string }[];
    return rows.map((r) => ({ seq: Number(r.seq), turnId: r.turnId, type: r.type, body: JSON.parse(r.body) }));
  } finally {
    db.close();
  }
}

/** Seqs of the whole thread: gapless from 1. */
function threadSeqs(dataDir: string, threadId: string): number[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db.prepare("SELECT seq FROM messages WHERE thread_id = ? ORDER BY seq").all(threadId) as {
      seq: number;
    }[];
    return rows.map((r) => Number(r.seq));
  } finally {
    db.close();
  }
}

const textOf = (rows: Row[], type = "text-delta"): string =>
  rows
    .filter((r) => r.type === type)
    .map((r) => String(r.body.text))
    .join("");

/** The scripted agent's reply text for `prompt`: the fixture's text with `{{prompt}}` filled. */
function fixtureReply(fixture: string, prompt: string): string {
  const parsed = JSON.parse(readFileSync(join(FIXTURES_DIR, `${fixture}.json`), "utf8")) as {
    steps: { type: string; text?: string }[];
  };
  return parsed.steps
    .filter((s) => s.type === "text")
    .map((s) => s.text!.replaceAll("{{prompt}}", prompt))
    .join("");
}

/** `rowsPerTurn` budget: at most this share of the baseline's (`budgets.json`'s factor). */
function rowsBudgetShare(): number {
  const budgets = readBudgetsFile() as Record<string, { factor?: number }>;
  const factor = budgets[ROWS_BUDGET_KEY]?.factor;
  if (factor === undefined) throw new Error(`budgets.json has no factor for ${ROWS_BUDGET_KEY}`);
  return factor;
}

function baselineRowsPerTurn(): number {
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as {
    metrics: Record<string, { median: number }>;
  };
  const median = baseline.metrics[ROWS_BUDGET_KEY]?.median;
  if (median === undefined) throw new Error("baseline.json has no perf-four-streams.rowsPerTurn");
  return median;
}

type BlockCounts = { h2: number; pre: number; table: number; li: number };

async function blockCounts(reply: Locator): Promise<BlockCounts> {
  return {
    h2: await reply.locator("h2").count(),
    pre: await reply.locator("pre").count(),
    table: await reply.locator("table").count(),
    li: await reply.locator("li").count(),
  };
}

async function expectLongCounts(reply: Locator): Promise<void> {
  await expect(reply.locator("h2")).toHaveCount(LONG_H2, { timeout: UI_TIMEOUT_MS });
  await expect(reply.locator("pre")).toHaveCount(LONG_PRE);
  await expect(reply.locator("table")).toHaveCount(LONG_TABLES);
  await expect(reply.locator("li")).toHaveCount(LONG_LI);
}

const assistantOf = (page: Page, threadId: string): Locator =>
  panelOf(page, threadId).getByTestId("message-assistant").last();

// ---- tests ----

test("coalesced-text-is-exact", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { launched, page, dataDir } = await withProject();
  const prompt = `${LONG_FIXTURE} c`;
  await send(page, prompt);
  const threadId = await firstThreadId(page);
  await idle(page, STREAM_DONE_TIMEOUT_MS);

  const rows = lastTurnRows(dataDir, threadId);
  const deltaRows = rows.filter((r) => r.type === "text-delta").length;
  const persisted = textOf(rows);
  const expected = fixtureReply(LONG_FIXTURE, prompt);
  expect(persisted.startsWith(`Long ${prompt}:\n\n`)).toBe(true);
  expect(persisted).toBe(expected);
  const baselineRows = baselineRowsPerTurn();
  const rowsShare = rowsBudgetShare();
  expect(deltaRows).toBeGreaterThan(0);
  expect(deltaRows).toBeLessThanOrEqual(rowsShare * baselineRows);
  const seqs = threadSeqs(dataDir, threadId);
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));

  const live = assistantOf(page, threadId);
  await expectLongCounts(live);
  const liveText = await live.innerText();
  const liveCounts = await blockCounts(live);
  await screenshot(page, "coalesced-text-is-exact", "live");

  await reopen(page, threadId);
  const replayed = assistantOf(page, threadId);
  await expectLongCounts(replayed);
  await expect(replayed).toHaveText(liveText, { useInnerText: true });
  const replayedCounts = await blockCounts(replayed);
  await screenshot(page, "coalesced-text-is-exact", "replayed");

  // A restarted app holds no client-side copy: this view is built from the compacted replay alone.
  const fresh = await relaunchAndOpen(launched, dataDir, threadId);
  const restarted = assistantOf(fresh, threadId);
  await expectLongCounts(restarted);
  await expect(restarted).toHaveText(liveText, { useInnerText: true });
  const diag = await serverDiagnostics(fresh, false);
  expect(diag.replays.lastEvents).toBeLessThan(diag.replays.lastRows);
  await screenshot(fresh, "coalesced-text-is-exact", "restarted");

  evidence("coalesced-text-is-exact", {
    test: "coalesced-text-is-exact",
    fixture: LONG_FIXTURE,
    textChars: persisted.length,
    expectedChars: expected.length,
    exact: persisted === expected,
    deltaRows,
    baselineRowsPerTurn: baselineRows,
    rowsBudget: rowsShare * baselineRows,
    turnRows: rows.length,
    threadSeqsGapless: true,
    liveCounts,
    replayedCounts,
    liveInnerTextChars: liveText.length,
    replay: { lastRows: diag.replays.lastRows, lastEvents: diag.replays.lastEvents },
  });
});

test("interleaved-parts-keep-order", async () => {
  const { page, dataDir } = await withProject();
  await send(page, `${INTERLEAVE_FIXTURE} go`);
  const threadId = await firstThreadId(page);
  await idle(page);
  const reply = assistantOf(page, threadId);
  await expect(reply).toContainText("Charlie part closes the reply.", { timeout: UI_TIMEOUT_MS });
  await openSteps(reply);

  // DOM order of the five parts, by document position.
  const domOrder = await reply.evaluate((root) => {
    const found: { label: string; node: Node }[] = [];
    const tool = root.querySelector('[data-testid="tool-row"]');
    const reasoning = root.querySelector('[data-testid="reasoning"]');
    if (tool) found.push({ label: "tool", node: tool });
    if (reasoning) found.push({ label: "reasoning", node: reasoning });
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const markers: [string, string][] = [
      ["A", "Alpha part"],
      ["B", "Bravo part"],
      ["C", "Charlie part"],
    ];
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      for (const [label, marker] of markers) {
        if (n.textContent?.includes(marker) && !found.some((f) => f.label === label)) found.push({ label, node: n });
      }
    }
    found.sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return found.map((f) => f.label);
  });
  expect(domOrder).toEqual(["A", "tool", "B", "reasoning", "C"]);
  await expect(reply.getByTestId("tool-row")).toHaveCount(1);
  await expect(reply.getByTestId("reasoning")).toHaveCount(1);
  await screenshot(page, "interleaved-parts-keep-order", "rendered");

  // Persisted kinds, each run of one kind and one part collapsed to one entry.
  const rows = lastTurnRows(dataDir, threadId);
  const parts: { kind: string; partId: string | null; text: string }[] = [];
  for (const r of rows) {
    if (!DELTA_TYPES.has(r.type) && r.type !== "tool-call" && r.type !== "tool-result") continue;
    const partId = DELTA_TYPES.has(r.type) ? String(r.body.partId) : null;
    const last = parts.at(-1);
    if (last !== undefined && DELTA_TYPES.has(r.type) && last.kind === r.type && last.partId === partId) {
      last.text += String(r.body.text);
    } else {
      parts.push({ kind: r.type, partId, text: DELTA_TYPES.has(r.type) ? String(r.body.text) : "" });
    }
  }
  expect(parts.map((p) => p.kind)).toEqual([
    "text-delta",
    "tool-call",
    "tool-result",
    "text-delta",
    "reasoning-delta",
    "text-delta",
  ]);
  const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, `${INTERLEAVE_FIXTURE}.json`), "utf8")) as {
    steps: { type: string; text?: string }[];
  };
  const fixtureTexts = fixture.steps.filter((s) => s.text !== undefined).map((s) => s.text);
  expect(parts.filter((p) => p.partId !== null).map((p) => p.text)).toEqual(fixtureTexts);
  // Every delta part is a distinct partId: no two parts were merged.
  const partIds = parts.filter((p) => p.partId !== null).map((p) => p.partId);
  expect(new Set(partIds).size).toBe(partIds.length);

  evidence("interleaved-parts-keep-order", {
    test: "interleaved-parts-keep-order",
    domOrder,
    persistedKinds: parts.map((p) => p.kind),
    deltaRowsByKind: {
      text: rows.filter((r) => r.type === "text-delta").length,
      reasoning: rows.filter((r) => r.type === "reasoning-delta").length,
    },
    partTextChars: parts.filter((p) => p.partId !== null).map((p) => p.text.length),
  });
});

test("interrupt-inside-window", async () => {
  test.setTimeout(LONG_TEST_TIMEOUT_MS);
  const { page, dataDir } = await withProject();
  const prompt = `${LONG_FIXTURE} i`;
  await send(page, prompt);
  const threadId = await firstThreadId(page);
  await expect(page.getByTestId("turn-running")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await page.waitForTimeout(STOP_AFTER_MS);
  await page.getByTestId("composer-stop").click();
  await idle(page);

  const live = assistantOf(page, threadId);
  await expect(live.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_USER);
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(1);
  const liveText = await live.innerText();
  await screenshot(page, "interrupt-inside-window", "interrupted");

  const rows = lastTurnRows(dataDir, threadId);
  const persisted = textOf(rows);
  const expected = fixtureReply(LONG_FIXTURE, prompt);
  // Absolute: what was kept is exactly the start of the reply (nothing lost inside, nothing doubled).
  expect(persisted.length).toBeGreaterThan(0);
  expect(persisted.length).toBeLessThan(expected.length);
  expect(expected.startsWith(persisted)).toBe(true);
  const terminals = rows.filter((r) => r.type === "turn-interrupted");
  expect(terminals).toHaveLength(1);
  expect(rows.filter((r) => r.type === "turn-completed" || r.type === "turn-failed")).toHaveLength(0);
  const interruptedSeq = terminals[0]!.seq;
  const deltasAfter = rows.filter((r) => DELTA_TYPES.has(r.type) && r.seq > interruptedSeq).length;
  expect(deltasAfter).toBe(0);
  // The terminal is the turn's last row.
  expect(rows.at(-1)!.type).toBe("turn-interrupted");
  // The persisted tail is on screen: the live view showed every stored delta.
  // `LONG_FIXTURE` opens with plain prose (`Long <prompt>:`, `Section 1 opens with…`), so any
  // non-empty prefix holds a qualifying word; none at all is a failure, never a skip.
  const tailWords = persisted.trim().split(/\s+/).filter((w) => /^[A-Za-z]{4,}$/.test(w));
  const tailWord = tailWords.at(-1);
  expect(tailWord).toBeDefined();
  expect(liveText).toContain(tailWord!);

  // A fresh replay renders the same text and still one Interrupted.
  await reopen(page, threadId);
  const replayed = assistantOf(page, threadId);
  await expect(replayed.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_USER, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(1);
  await expect(replayed).toHaveText(liveText, { useInnerText: true });
  await screenshot(page, "interrupt-inside-window", "replayed");

  evidence("interrupt-inside-window", {
    test: "interrupt-inside-window",
    stopAfterMs: STOP_AFTER_MS,
    persistedChars: persisted.length,
    fixtureChars: expected.length,
    persistedIsPrefix: true,
    deltaRows: rows.filter((r) => r.type === "text-delta").length,
    deltaRowsAfterInterrupted: deltasAfter,
    interruptedRows: terminals.length,
    liveInnerTextChars: liveText.length,
  });
});

test("stream-failure-keeps-text", async () => {
  const { page, dataDir } = await withProject();
  const prompt = `${CRASH_FIXTURE} f`;
  await send(page, prompt);
  const threadId = await firstThreadId(page);
  await idle(page);
  const live = assistantOf(page, threadId);
  await expect(live.getByTestId("turn-error")).toHaveText(`The session ended with an error: ${CRASH_MESSAGE}`, { timeout: UI_TIMEOUT_MS });
  await expect(live).toContainText(CRASH_TAIL);
  const liveText = await live.innerText();
  await screenshot(page, "stream-failure-keeps-text", "failed");

  // Every chunk emitted before the failure is stored, including the window open when it failed.
  const rows = lastTurnRows(dataDir, threadId);
  const persisted = textOf(rows);
  const expected = fixtureReply(CRASH_FIXTURE, prompt);
  expect(persisted).toBe(expected);
  expect(persisted.endsWith(CRASH_TAIL)).toBe(true);
  const failedRows = rows.filter((r) => r.type === "turn-failed");
  expect(failedRows).toHaveLength(1);
  expect(failedRows[0]!.body.message).toBe(CRASH_MESSAGE);
  expect(rows.at(-1)!.type).toBe("turn-failed");
  expect(rows.filter((r) => r.type === "turn-completed" || r.type === "turn-interrupted")).toHaveLength(0);

  await reopen(page, threadId);
  const replayed = assistantOf(page, threadId);
  await expect(replayed.getByTestId("turn-error")).toHaveText(`The session ended with an error: ${CRASH_MESSAGE}`, { timeout: UI_TIMEOUT_MS });
  await expect(replayed).toHaveText(liveText, { useInnerText: true });
  await screenshot(page, "stream-failure-keeps-text", "replayed");

  evidence("stream-failure-keeps-text", {
    test: "stream-failure-keeps-text",
    fixture: CRASH_FIXTURE,
    persistedChars: persisted.length,
    expectedChars: expected.length,
    exact: persisted === expected,
    deltaRows: rows.filter((r) => r.type === "text-delta").length,
    failedRows: failedRows.length,
  });
});

test("hang-text-shows", { tag: PERF_TAG }, async () => {
  const { page } = await withProject();
  // Page-side clock: when `turn-running` and the hang step's text first appear.
  await page.evaluate((text) => {
    const w = window as unknown as { __hang?: { running?: number; text?: number } };
    w.__hang = {};
    const check = () => {
      const h = w.__hang!;
      if (h.running === undefined && document.querySelector('[data-testid="turn-running"]') !== null) {
        h.running = performance.now();
      }
      if (h.text === undefined) {
        const replies = document.querySelectorAll('[data-testid="message-assistant"]');
        const last = replies[replies.length - 1];
        if (last?.textContent?.includes(text)) h.text = performance.now();
      }
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, HANG_TEXT);
  await send(page, "hang");
  await expect(page.getByTestId("message-assistant").last()).toContainText(HANG_TEXT, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-running")).toBeVisible();
  const times = await page.evaluate(() => (window as unknown as { __hang: { running?: number; text?: number } }).__hang);
  expect(times.running).toBeDefined();
  expect(times.text).toBeDefined();
  const textAfterRunningMs = times.text! - times.running!;
  expect(textAfterRunningMs).toBeLessThanOrEqual(HANG_TEXT_MAX_MS);
  await screenshot(page, "hang-text-shows", "text-visible");
  // Still hanging: the text showed without any later event to flush it.
  await expect(page.getByTestId("turn-running")).toBeVisible();
  await page.getByTestId("composer-stop").click();
  await idle(page);
  await expect(page.getByTestId("turn-interrupted")).toHaveCount(1);

  evidence("hang-text-shows", {
    test: "hang-text-shows",
    textAfterRunningMs,
    budgetMs: HANG_TEXT_MAX_MS,
  });
});

test("replay-is-compacted", async () => {
  test.setTimeout(SEEDED_TEST_TIMEOUT_MS);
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
  while ((await page.getByTestId("dock-tab").count()) > 0) {
    const before = await page.getByTestId("dock-tab").count();
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("dock-tab")).toHaveCount(before - 1, { timeout: UI_TIMEOUT_MS });
  }
  await rowOf(page, threadId).click();
  const panel = panelOf(page, threadId);
  const lastHeading = replyHeading(LONG_THREAD_SEED.turns);
  const lastTurn = turnText(LONG_THREAD_SEED.turns);
  await expect(panel.getByRole("heading", { name: lastHeading, exact: true })).toBeVisible({ timeout: OPEN_TIMEOUT_MS });
  await expect(panel.getByTestId("message-user").filter({ hasText: lastTurn })).toHaveCount(1);
  const diag = await serverDiagnostics(page, false);
  const maxEvents = LONG_THREAD_SEED.turns * EVENTS_PER_SEEDED_TURN;
  expect(diag.replays.lastRows).toBe(rows);
  expect(diag.replays.lastEvents).toBeGreaterThan(0);
  expect(diag.replays.lastEvents).toBeLessThanOrEqual(maxEvents);
  await screenshot(page, "replay-is-compacted", "opened");

  evidence("replay-is-compacted", {
    test: "replay-is-compacted",
    seededTurns: LONG_THREAD_SEED.turns,
    seededRows: rows,
    lastRows: diag.replays.lastRows,
    lastEvents: diag.replays.lastEvents,
    maxEvents,
    replayTiming: diag.replays.timing,
  });
});
