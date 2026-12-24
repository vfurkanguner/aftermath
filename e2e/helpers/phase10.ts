import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type CDPSession, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { undoPhase10Schema } from "./accounts-migration";
import { undoMigrationsSinceAuth } from "./later-migrations";
import { makeBoardRepo } from "./board";
import { panelOf } from "./dock";
import { launchApp, type Launched } from "./launch";
import { buildP10Fixtures } from "./markdown";
import { openCdp, serverDiagnostics, type ServerDiagnostics, type Timing } from "./perf";
import {
  addProjectRpc,
  connected,
  createThread,
  DIAGNOSTICS_ENV,
  FAKE_CLAUDE_AUTH,
  rpcDetailed,
  seedHome,
  sendRpc,
  storedEvents,
  waitTurnEnd,
  type ScratchHome,
  type StoredEvent,
  type ThreadView,
} from "./phase9";
import { repoName } from "./project";
import { createReporter, mergePerf, perfOk, type PerfMetric } from "./report";
import { seedLongThread, LONG_THREAD_SEED } from "./seed";
import { webAssetsDir } from "./target";
import { LEAK_HEAP_SLACK_BYTES, LEAK_LISTENERS_SLACK, LEAK_NODES_SLACK } from "./usage-perf";
import { showSidebarTab } from "./sidebar-tab";

/*
 * Phase 10 helpers: the launch on a scratch home with the scripted agent (corpora expanded), the
 * account-CLI stand-in and the diagnostics probes; the budget table; the search RPC; the typed
 * renderer counters (spotlight, markdown, turn rail); reduced motion, animation and idle probes;
 * console/CSP collection; the pre-0010 downgrade; window sizing for the audit; and the boot
 * request set for the lazy-chunk test.
 *
 * Safety (Global Constraints, preflight F12): every launch passes `home` and sets
 * `AFTERMATH_TEST_ACCOUNT_CLI` to phase 9's stand-in, so nothing can run the real
 * `claude auth login` or read the Keychain. Evidence holds counts, booleans, ids and hashes.
 */

export const PHASE = "phase-10";
export const p10 = createReporter(PHASE);

// ---------------------------------------------------------------- names mirrored from the code

/** `packages/contracts/src/search.ts` (E2E cannot import the workspace packages). */
export const SEARCH_KINDS = ["thread", "turn", "card", "file"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];
export const SEARCH_QUERY_MAX_CHARS = 200;
export const SEARCH_TOKENS_MAX = 8;
export const SEARCH_GROUP_LIMIT = 8;
export const SEARCH_SNIPPET_TOKENS = 12;
export const FILE_QUERY_MIN_CHARS = 3;
/** Server-only constants (preflight R5): mirrored here, named in Global Constraints. */
export const SEARCH_INDEX_CHUNK = 32;
export const SEARCH_TURN_BODY_MAX_CHARS = 32_768;
export const FILE_INDEX_TTL_MS = 30_000;
export const FILE_INDEX_MAX_PATHS = 100_000;
/** `apps/web/src/spotlight/constants.ts`. */
export const SPOTLIGHT_DEBOUNCE_MS = 60;
export const SPOTLIGHT_RECENT_THREADS = 8;
export const SPOTLIGHT_PREFIXES = { commands: ">", cards: "#", files: "/" } as const;
/** `apps/web/src/markdown/constants.ts`. */
export const MERMAID_SOURCE_MAX_CHARS = 20_000;
export const MERMAID_IDLE_TIMEOUT_MS = 500;
export const ALERT_KINDS = ["note", "tip", "important", "warning", "caution"] as const;
/** `apps/web/src/motion/tokens.ts` / the CSS variables in `styles.css`. */
export const MOTION_FAST_MS = 120;
export const MOTION_BASE_MS = 180;
export const MOTION_SLOW_MS = 240;
export const REVEAL_FLASH_MS = 1_200;
/** `apps/web/src/chat/turn-rail/constants.ts` (T11). */
export const TURN_RAIL_MIN_TURNS = 2;
export const TURN_RAIL_MIN_PANEL_PX = 848;
export const TURN_RAIL_TICK_PX = 12;
export const TURN_RAIL_TICK_ACTIVE_PX = 24;
/** Ticks mounted beyond each edge of the rail's view (mirrors the app's TURN_RAIL_OVERSCAN, P10-R23). */
export const TURN_RAIL_OVERSCAN = 8;
/** Distance between two ticks (P10-R20); tick `i` sits at `i × pitch` in the rail's box. */
export const TURN_RAIL_PITCH_PX = 10;
/** The dash's centre inside its tick box (P10-R20): the box is 24 px tall but a later tick paints over all of it past the 10 px band. */
export const TURN_RAIL_DASH_CENTER_PX = 5;
/** The dash's horizontal centre: 4 px left padding plus half a resting 12 px dash. */
export const TURN_RAIL_DASH_X_PX = 10;
export const TURN_RAIL_HOVER_OPEN_MS = 150;
export const TURN_RAIL_HOVER_CLOSE_MS = 100;
export const TURN_RAIL_PREVIEW_LINES = 3;
export const TURN_RAIL_PREVIEW_MAX_CHARS = 280;
/** `apps/web/src/chat/turn-list.tsx`. */
export const VIRTUALIZE_MIN_TURNS = 40;
/** The `0010_search` and `0011_bookmarks` migrations' ledger ids. */
export const SEARCH_MIGRATION_ID = 10;
/** The §7.8 tokens the phase-10 tests compare computed colours against. */
export const COLOUR_TOKENS = { text: "--text", textMuted: "--text-muted", danger: "--danger", link: "--link", border: "--border" } as const;
/** Copy the tests read (spec §11.7, plan T3). */
export const COPY = {
  filesHint: /Type 3\+ characters to search files/i,
  indexing: /Indexing/i,
  noResults: /No results for/i,
  bookmarkTurn: "Bookmark turn",
  removeBookmark: "Remove bookmark",
  bookmarkFailed: /Couldn.t save the bookmark/i,
  turnsNav: "Turns",
  diagramTooLarge: /Diagram too large to render/i,
} as const;

// ---------------------------------------------------------------- budgets (Global Constraints table)

export const SPOTLIGHT_OPEN_MS = 100;
/** H */
export const SPOTLIGHT_FIRST_KEY_LOST = 0;
/** H */
export const SPOTLIGHT_TYPING_P95_MS = 16;
export const SPOTLIGHT_KEY_TO_RESULTS_P95_MS = 150;
export const SEARCH_SERVER_QUERY_P95_MS = 30;
export const FILE_INDEX_REFRESH_MAX_MS = 400;
export const SEARCH_MIGRATION_10K_MAX_MS = 1_500;
export const SEARCH_INDEX_CHUNK_P95_MS = 25;
export const SEARCH_FRESHNESS_P95_MS = 500;
/** H */
export const SEARCH_IDLE_FRAMES = 0;
/** H */
export const ANIMATIONS_RUNNING_IDLE = 0;
/** H */
export const REDUCED_MOTION_ANIMATIONS = 0;
/** H */
export const HISTORY_ENTER_ANIMATIONS = 0;
export const TRANSITION_DROPPED_FRAME_PCT = 5;
export const TRANSITION_LONG_TASKS50 = 0;
export const RICH_THREAD_OPEN_MS = 800;
export const RICH_FOUR_STREAMS_LONG_TASKS50 = 0;
/** H */
export const MERMAID_RENDERS_WHILE_STREAMING = 0;
/** H */
export const LAZY_CHUNKS_AT_BOOT = 0;
/** H */
export const MERMAID_ORPHAN_NODES = 0;
/** Gzip growth of the boot JS+CSS (judged by T2/T3/T11 at build time, not by an E2E test). */
export const PHASE10_BUNDLE_MAX_GZIP_BYTES = 40_960;
export const TURN_RAIL_MOUNT_MS = 16;
/** H */
export const TURN_RAIL_SCROLL_TICK_RENDERS = 0;
export const TURN_RAIL_SCROLL_DROPPED_FRAME_PCT = 5;
export const TURN_RAIL_HOVER_PREVIEW_MS = 50;
export const TURN_RAIL_CLICK_REVEAL_MS = 300;
/** H, phase 5b's (imported, never redefined: preflight D30). */
export { LEAK_HEAP_SLACK_BYTES, LEAK_LISTENERS_SLACK, LEAK_NODES_SLACK };
/** Rounds and sizes the budget table names. */
export const SPOTLIGHT_OPEN_ROUNDS = 5;
export const SPOTLIGHT_CYCLES = 50;
export const SPOTLIGHT_QUERIES = 40;
export const RICH_CYCLES = 20;
export const RICH_THREAD_TURNS = 200;
export const RICH_MERMAID_EVERY = 20;
export const FRESHNESS_TURNS = 20;
export const MOTION_FRAME_ROUNDS = 20;
export const TURN_RAIL_ROUNDS = 5;
export const TURN_RAIL_HOVER_ROUNDS = 10;
export const TURN_RAIL_CYCLES = 20;
export const IDLE_WINDOW_MS = 5_000;
/** Phase 4b's rule: medians of ≥ 3 rounds. */
export const PERF_ROUNDS = 3;

/**
 * Records one metric through the one perf writer (`mergePerf`, preflight F31) and expects it
 * within budget (soft, so one miss still records every row). `hard` is the plan's H column.
 */
export function recordP10Perf(
  test: string,
  metric: string,
  value: number | null,
  budget: number | null,
  opts: { hard?: boolean; informational?: true; measured?: Record<string, unknown> } = {},
): void {
  const row: PerfMetric = {
    value,
    budget,
    ok: perfOk(value, budget, opts.informational === true),
    hard: opts.hard === true,
    ...(opts.informational ? { informational: true as const } : {}),
  };
  mergePerf(PHASE, test, { [metric]: row }, opts.measured ?? {});
  if (opts.informational) return;
  expect.soft(value, `${test}.${metric} was not measured`).not.toBeNull();
  if (value !== null && budget !== null) expect.soft(value, `${test}.${metric} = ${value} over budget ≤ ${budget}`).toBeLessThanOrEqual(budget);
}

// ---------------------------------------------------------------- launch

export type P10Home = ScratchHome & { fixturesDir: string };

/** Phase 9's scratch home plus the expanded phase-10 fixtures (inside the scratch root) and a fixed zsh prompt. */
export function seedP10Home(): P10Home {
  const h = seedHome();
  const fixturesDir = buildP10Fixtures(join(h.root, "fixtures-phase-10"));
  // Terminal screens: the scratch home is ZDOTDIR (launch.ts); a fixed prompt keeps user/host out of PNGs.
  writeFileSync(join(h.home, ".zshrc"), "PS1='%1~ %# '\n");
  return { ...h, fixturesDir };
}

/**
 * Every phase-10 launch (preflight F12, F31): `launchApp(env, { dataDir, home })` with the
 * scripted agent on the expanded fixtures, phase 9's account-CLI stand-in and the diagnostics
 * probes. Hidden, like every E2E launch.
 */
export function launchP10(h: P10Home, env: Record<string, string> = {}): Promise<Launched> {
  return launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: h.fixturesDir, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...DIAGNOSTICS_ENV, ...env },
    { dataDir: h.dataDir, home: h.home },
  );
}

export type P10Env = {
  h: P10Home;
  launched: Launched;
  app: ElectronApplication;
  page: Page;
  dataDir: string;
  repo: string;
  projectId: string;
  project: string;
};

/** Tracks what a spec must close and remove after each test. */
export type Tracker = { apps: Launched[]; homes: P10Home[]; cleanups: (() => void | Promise<void>)[] };
export const newTracker = (): Tracker => ({ apps: [], homes: [], cleanups: [] });

export async function disposeTracker(t: Tracker): Promise<void> {
  try {
    for (const a of t.apps) await a.app.close().catch(() => undefined);
    for (const c of t.cleanups) await Promise.resolve(c()).catch(() => undefined);
    for (const h of t.homes) h.cleanup();
  } finally {
    t.apps.length = 0;
    t.homes.length = 0;
    t.cleanups.length = 0;
  }
}

export function homeOf(t: Tracker): P10Home {
  const h = seedP10Home();
  t.homes.push(h);
  return h;
}

export async function launchTracked(t: Tracker, h: P10Home, env: Record<string, string> = {}): Promise<Launched> {
  const launched = await launchP10(h, env);
  t.apps.push(launched);
  await connected(launched.page);
  return launched;
}

/** A scratch git repo (removed with the test). */
export function repoOf(t: Tracker): string {
  const repo = makeBoardRepo();
  t.cleanups.push(() => rmSync(join(repo, ".."), { recursive: true, force: true }));
  return repo;
}

/** A scratch home, the app on it, and one project (a scratch git repo). */
export async function setupP10(t: Tracker, env: Record<string, string> = {}, h: P10Home = homeOf(t)): Promise<P10Env> {
  const launched = await launchTracked(t, h, env);
  const repo = repoOf(t);
  const projectId = await addProjectRpc(launched.page, repo);
  await showSidebarTab(launched.page, "projects");
  await expect(launched.page.locator(`[data-testid="sidebar-project"][data-project-name="${repoName(repo)}"]`)).toBeAttached({ timeout: UI_MS });
  // Back to the plain list the app opens on: every thread's row shows, whatever its project.
  await showSidebarTab(launched.page, "recents");
  return { h, launched, app: launched.app, page: launched.page, dataDir: launched.dataDir, repo, projectId, project: repoName(repo) };
}

/** Closes the app of `e` and launches it again on the same home and data. */
export async function relaunchP10(t: Tracker, e: P10Env, env: Record<string, string> = {}): Promise<P10Env> {
  await e.launched.app.close();
  t.apps.splice(t.apps.indexOf(e.launched), 1);
  const launched = await launchTracked(t, e.h, env);
  return { ...e, launched, app: launched.app, page: launched.page };
}

/** Closes the app (for a direct DB write); relaunch with `launchTracked` on the same home. */
export async function closeApp(t: Tracker, e: P10Env): Promise<void> {
  await e.launched.app.close();
  t.apps.splice(t.apps.indexOf(e.launched), 1);
}

export const UI_MS = 10_000;
export const TURN_MS = 20_000;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- chat

/** A thread through `CreateThread`, its sidebar row visible. */
export async function threadOf(page: Page, projectId: string, title: string, opts: { permissionMode?: "auto" | "ask" } = {}): Promise<ThreadView> {
  const thread = await createThread(page, projectId, title, opts);
  await expect(page.getByTestId("thread-row").filter({ hasText: title }).first()).toBeVisible({ timeout: UI_MS });
  return thread;
}

/** Opens a thread's panel from its sidebar row and returns the panel. */
export async function openThreadPanel(page: Page, thread: { id: string; title: string }): Promise<Locator> {
  await page.getByTestId("thread-row").filter({ hasText: thread.title }).first().click();
  const panel = panelOf(page, thread.id);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
}

/** Sends through the panel's composer and waits for the turn's terminal event in the DB. */
export async function sendAndWait(page: Page, dataDir: string, panel: Locator, threadId: string, text: string, ms = TURN_MS): Promise<StoredEvent> {
  const before = new Set(storedEvents(dataDir, threadId).map((e) => e.turnId));
  await panel.getByTestId("composer-input").fill(text);
  await panel.getByTestId("composer-send").click();
  let turnId: string | undefined;
  await expect
    .poll(() => (turnId = storedEvents(dataDir, threadId).find((e) => !before.has(e.turnId))?.turnId) !== undefined, { timeout: UI_MS, intervals: [50] })
    .toBe(true);
  const end = await waitTurnEnd(dataDir, threadId, turnId, ms);
  void page;
  return end;
}

/** `SendMessage` through the RPC and the turn's terminal event. */
export async function rpcTurn(page: Page, dataDir: string, threadId: string, text: string, ms = TURN_MS): Promise<StoredEvent> {
  const turnId = await sendRpc(page, threadId, text);
  return waitTurnEnd(dataDir, threadId, turnId, ms);
}

/** The assistant messages of a panel, in order. */
export const assistantMessages = (panel: Locator): Locator => panel.getByTestId("message-assistant");

/**
 * The visible draft's panel, newest last. `draft-thread` is the draft's Home v2 screen (the
 * composer is inside it); composer controls are found from the panel all the same. A draft in a
 * background tab stays mounted but hidden, hence the visibility filter.
 */
export const draftPanel = (page: Page): Locator =>
  page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread"), visible: true }).last();


/** True when the element's box intersects the viewport of its panel. */
export async function inPanelViewport(panel: Locator, target: Locator): Promise<boolean> {
  const p = await panel.boundingBox();
  const b = await target.boundingBox();
  if (p === null || b === null) return false;
  return b.y + b.height > p.y && b.y < p.y + p.height && b.height > 0;
}

/** Scrolls every scrollable ancestor of the panel's turn list to the bottom. */
export async function scrollChatToBottom(panel: Locator): Promise<void> {
  await panel.evaluate((root) => {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
      if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
    }
  });
}

/** Scrolls the panel's main scroller to `fraction` (0 = top, 1 = bottom); returns the scroller's height. */
export async function scrollChatTo(panel: Locator, fraction: number): Promise<number> {
  return panel.evaluate((root, f) => {
    let best: HTMLElement | null = null;
    for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
      if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
        if (best === null || el.scrollHeight > best.scrollHeight) best = el;
      }
    }
    if (best === null) return 0;
    best.scrollTop = (best.scrollHeight - best.clientHeight) * f;
    return best.scrollHeight;
  }, fraction);
}

// ---------------------------------------------------------------- seeds on a closed app

/**
 * Phase 4b's 500-turn thread (`seedLongThread`) with a needle in turn `needleTurn`'s prompt, so a
 * search for the needle hits that one far turn. The app must be closed.
 */
export function seedFarTurnThread(
  dataDir: string,
  projectId: string,
  opts: { turns?: number; needle: string; needleTurn?: number; title?: string },
): { threadId: string; turnIds: string[]; needleTurnId: string } {
  const turns = opts.turns ?? LONG_THREAD_SEED.turns;
  const { threadId } = seedLongThread(dataDir, { ...LONG_THREAD_SEED, turns, projectId });
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    const turnIds = (db.prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'user-message' ORDER BY seq").all(threadId) as { t: string }[]).map((r) => r.t);
    const needleTurnId = turnIds[(opts.needleTurn ?? 3) - 1]!;
    db.prepare("UPDATE messages SET body = json_set(body, '$.text', json_extract(body, '$.text') || ' ' || ?) WHERE thread_id = ? AND turn_id = ? AND type = 'user-message'").run(opts.needle, threadId, needleTurnId);
    if (opts.title !== undefined) db.prepare("UPDATE threads SET title = ? WHERE id = ?").run(opts.title, threadId);
    return { threadId, turnIds, needleTurnId };
  } finally {
    db.close();
  }
}

const DB_FILE = "aftermath.db";

/** A read-write handle on the app's database (the app must be closed for writes). */
export function withDb<T>(dataDir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export type SearchUndo = { droppedTriggers: string[]; droppedTables: string[]; ledgerRowsRemoved: number };

/** T12's `0012_worktree_origin` ledger id. */
export const WORKTREE_ORIGIN_MIGRATION_ID = 12;

/**
 * Undoes `0012_worktree_origin` on an open database (idempotent): drops `worktrees.origin` (its
 * column CHECK is its own, so SQLite allows the drop). Ledger rows are the caller's.
 */
export function undoWorktreeOrigin(db: DatabaseSync): boolean {
  const cols = (db.prepare("SELECT name FROM pragma_table_info('worktrees')").all() as { name: string }[]).map((r) => r.name);
  if (!cols.includes("origin")) return false;
  db.exec('ALTER TABLE worktrees DROP COLUMN "origin"');
  return true;
}
export { undoPhase10Schema };

/**
 * The database as it was at schema 0011 (plan T12 `downgradeTo0011`, phase 9's pattern): chat rows
 * must not exist (they have no meaning before 0012), `worktrees.origin` is dropped and the ledger
 * rows from 0012 on are deleted. The app must be closed. Returns whether the column was there.
 */
export function downgradeTo0011(dataDir: string): { droppedOrigin: boolean; ledgerRowsRemoved: number } {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      const hasOrigin = (db.prepare("SELECT name FROM pragma_table_info('worktrees')").all() as { name: string }[]).some((r) => r.name === "origin");
      if (hasOrigin) {
        const chats = Number((db.prepare("SELECT COUNT(*) AS n FROM worktrees WHERE origin = 'chat'").get() as { n: number }).n);
        if (chats > 0) throw new Error(`downgradeTo0011: ${chats} chat worktree rows exist (no meaning before 0012)`);
      }
      const droppedOrigin = undoWorktreeOrigin(db);
      // 0016 and later run again at the next boot: their objects go too.
      undoMigrationsSinceAuth(db);
      const ledgerRowsRemoved = Number(db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id >= ?").run(WORKTREE_ORIGIN_MIGRATION_ID).changes);
      db.exec("COMMIT");
      return { droppedOrigin, ledgerRowsRemoved };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/**
 * The database as it was at schema 0009 (preflight F32, phase 9's `downgradeTo0008` pattern):
 * every object of `0010_search` and of `0011_bookmarks` (if present) is dropped, read from the
 * database itself (triggers whose SQL names a search, file-path or bookmark table first, then
 * the FTS5 virtual tables, which take their shadow tables with them, then the plain tables), and
 * the ledger rows from 0010 on are deleted. The app must be closed.
 */
export function downgradeTo0009(dataDir: string): SearchUndo {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      // The shared undo (accounts-migration.ts): 0010 and 0011's objects, and T12's 0012 column
      // too (later than 0009, so the next boot runs 0012 again and must find no column).
      const undo = undoPhase10Schema(db);
      const ledgerRowsRemoved = Number(db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id >= ?").run(SEARCH_MIGRATION_ID).changes);
      db.exec("COMMIT");
      return { droppedTriggers: undo.droppedTriggers, droppedTables: undo.droppedTables, ledgerRowsRemoved };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- search

export type SnippetSegment = { text: string; hit: boolean };
export type SearchHit = {
  kind: SearchKind;
  id: string;
  projectId: string;
  threadId: string | null;
  turnId: string | null;
  cardId: string | null;
  path: string | null;
  title: string;
  snippet: SnippetSegment[];
  atMs: number | null;
};
export type SearchResult = { hits: SearchHit[]; indexPending: number; filesTruncated: boolean; tookMs: number };

/** One `Search` through the page's token; failures come back with their `reason`. */
export async function searchRpc(
  page: Page,
  query: string,
  opts: { kinds?: readonly SearchKind[]; projectId?: string | null } = {},
): Promise<{ ok: true; value: SearchResult } | { ok: false; tag: string; reason: string | null }> {
  const exit = await rpcDetailed(page, "Search", { query, kinds: [...(opts.kinds ?? SEARCH_KINDS)], projectId: opts.projectId ?? null });
  if (exit.ok) return { ok: true, value: exit.value as SearchResult };
  return { ok: false, tag: exit.tag, reason: typeof exit.error?.reason === "string" ? exit.error.reason : null };
}

/** `Search` that must succeed. */
export async function search(page: Page, query: string, opts: { kinds?: readonly SearchKind[]; projectId?: string | null } = {}): Promise<SearchResult> {
  const r = await searchRpc(page, query, opts);
  if (!r.ok) throw new Error(`Search failed: ${r.tag} ${r.reason ?? ""}`);
  return r.value;
}

/** Waits until the indexer queue is empty (the indexer is woken by turn events, never by a timer). */
export async function waitIndexed(page: Page, ms = 30_000): Promise<void> {
  await expect.poll(async () => (await search(page, "zzzzwaitindexed", { kinds: ["turn"] })).indexPending, { timeout: ms, intervals: [100] }).toBe(0);
}

/** The text of a snippet with hit runs wrapped as `[…]`. */
export const snippetText = (s: readonly SnippetSegment[]): string => s.map((x) => (x.hit ? `[${x.text}]` : x.text)).join("");

// ---------------------------------------------------------------- diagnostics

export type P10ServerDiagnostics = ServerDiagnostics & {
  search: { indexPending: number; chunkMs: Timing; queryMs: Timing; fileRefreshMs: Timing };
};

export async function p10Diag(page: Page, gc = false): Promise<P10ServerDiagnostics> {
  return (await serverDiagnostics(page, gc)) as P10ServerDiagnostics;
}

export type P10RendererCounters = {
  spotlight: { inflight: number; subscriptions: number };
  markdown: { mermaidRenders: number; mermaidRendersWhileStreaming: number };
  /** T11's counters; `mountMs` is a `Timing` or the last sample, whichever T11 exposes. */
  turnRail: { subscriptions: number; observers: number; tickRenders: number; tickMounts: number; navRenders: number; mountMs: Timing | number | null };
};

/**
 * The renderer's phase-10 counters from `window.__aftermathDiag()` (preflight F3: this typed reader
 * lives here, not in phase 4b's `perf.ts`). A missing field reads -1, never 0.
 */
export function p10RendererDiag(page: Page): Promise<P10RendererCounters> {
  return page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => Record<string, unknown> }).__aftermathDiag;
    if (typeof probe !== "function") throw new Error("window.__aftermathDiag is missing");
    const d = probe() as {
      spotlight?: { inflight?: number; subscriptions?: number };
      markdown?: { mermaidRenders?: number; mermaidRendersWhileStreaming?: number };
      turnRail?: { subscriptions?: number; observers?: number; tickRenders?: number; tickMounts?: number; navRenders?: number; mountMs?: unknown };
    };
    const mount = d.turnRail?.mountMs;
    return {
      spotlight: { inflight: d.spotlight?.inflight ?? -1, subscriptions: d.spotlight?.subscriptions ?? -1 },
      markdown: { mermaidRenders: d.markdown?.mermaidRenders ?? -1, mermaidRendersWhileStreaming: d.markdown?.mermaidRendersWhileStreaming ?? -1 },
      turnRail: {
        subscriptions: d.turnRail?.subscriptions ?? -1,
        observers: d.turnRail?.observers ?? -1,
        tickRenders: d.turnRail?.tickRenders ?? -1,
        tickMounts: d.turnRail?.tickMounts ?? -1,
        navRenders: d.turnRail?.navRenders ?? -1,
        mountMs: typeof mount === "number" || (typeof mount === "object" && mount !== null) ? (mount as Timing | number) : null,
      },
    };
  });
}

// ---------------------------------------------------------------- reduced motion and animation probes

/** S5's method (T0 spike passed): `emulateMedia({ reducedMotion })` flips `matchMedia` in the window. */
export async function setReducedMotion(page: Page, reduce: boolean): Promise<void> {
  await page.emulateMedia({ reducedMotion: reduce ? "reduce" : "no-preference" });
  expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(reduce);
}

export type StartedAnimation = { kind: string; name: string; durationMs: number; target: string; /** The target sits inside a turn (`[data-turn-key]`). */ inTurn: boolean };

/**
 * Records every animation started from now on whose effective duration is > 0: CSS animations
 * (`animationstart`), CSS transitions (`transitionrun`, which only fires for a transition that
 * runs) and Web Animations (`motion`), the last two also by polling `document.getAnimations()`.
 */
export async function startAnimationRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Rec = { kind: string; name: string; durationMs: number; target: string; inTurn: boolean };
    const w = window as unknown as { __amAnim?: { started: Rec[]; enterClassAdds: number; stop: () => void } };
    w.__amAnim?.stop();
    const started: Rec[] = [];
    const seen = new WeakSet<Animation>();
    const describe = (el: EventTarget | null): string => {
      if (!(el instanceof Element)) return "?";
      const id = el.getAttribute("data-testid");
      return `${el.tagName.toLowerCase()}${id ? `[${id}]` : ""}${el.classList.length > 0 ? `.${Array.from(el.classList).slice(0, 3).join(".")}` : ""}`;
    };
    const inTurn = (el: EventTarget | null | undefined): boolean => el instanceof Element && el.closest("[data-turn-key]") !== null;
    const secondsToMs = (v: string): number => Math.max(0, ...v.split(",").map((x) => (x.trim().endsWith("ms") ? parseFloat(x) : parseFloat(x) * 1000)).filter((n) => Number.isFinite(n)));
    const onAnimation = (e: AnimationEvent): void => {
      const ms = e.target instanceof Element ? secondsToMs(getComputedStyle(e.target).animationDuration) : 0;
      if (ms > 0) started.push({ kind: "css-animation", name: e.animationName, durationMs: ms, target: describe(e.target), inTurn: inTurn(e.target) });
    };
    const onTransition = (e: TransitionEvent): void => {
      const ms = e.target instanceof Element ? secondsToMs(getComputedStyle(e.target).transitionDuration) : 0;
      if (ms > 0) started.push({ kind: "css-transition", name: e.propertyName, durationMs: ms, target: describe(e.target), inTurn: inTurn(e.target) });
    };
    document.addEventListener("animationstart", onAnimation, true);
    document.addEventListener("transitionrun", onTransition, true);
    const poll = setInterval(() => {
      for (const a of document.getAnimations()) {
        if (seen.has(a)) continue;
        seen.add(a);
        const d = a.effect?.getComputedTiming().duration;
        const ms = typeof d === "number" ? d : 0;
        if (ms > 0 && !(a instanceof CSSAnimation) && !(a instanceof CSSTransition)) {
          const target = a.effect instanceof KeyframeEffect ? a.effect.target : null;
          started.push({ kind: "web-animation", name: a.id || "anonymous", durationMs: ms, target: describe(target), inTurn: inTurn(target) });
        }
      }
    }, 16);
    let enterClassAdds = 0;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "attributes" && r.target instanceof Element && r.target.classList.contains("am-enter")) enterClassAdds++;
        for (const n of Array.from(r.addedNodes)) {
          if (n instanceof Element) enterClassAdds += (n.classList.contains("am-enter") ? 1 : 0) + n.querySelectorAll(".am-enter").length;
        }
      }
    });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    const state = {
      started,
      get enterClassAdds() {
        return enterClassAdds;
      },
      stop: () => {
        clearInterval(poll);
        mo.disconnect();
        document.removeEventListener("animationstart", onAnimation, true);
        document.removeEventListener("transitionrun", onTransition, true);
      },
    };
    w.__amAnim = state as unknown as { started: Rec[]; enterClassAdds: number; stop: () => void };
  });
}

export async function stopAnimationRecorder(page: Page): Promise<{ started: StartedAnimation[]; enterClassAdds: number }> {
  return page.evaluate(() => {
    const w = window as unknown as { __amAnim?: { started: StartedAnimation[]; enterClassAdds: number; stop: () => void } };
    const s = w.__amAnim;
    if (s === undefined) throw new Error("animation recorder not started");
    s.stop();
    delete w.__amAnim;
    return { started: s.started, enterClassAdds: s.enterClassAdds };
  });
}

/** The most `running` animations seen in any 100 ms sample over `ms`. */
export function runningAnimationsOver(page: Page, ms: number): Promise<{ max: number; names: string[] }> {
  return page.evaluate(async (windowMs) => {
    let max = 0;
    const names = new Set<string>();
    const end = performance.now() + windowMs;
    while (performance.now() < end) {
      const running = document.getAnimations().filter((a) => a.playState === "running");
      max = Math.max(max, running.length);
      for (const a of running) {
        const t = a.effect instanceof KeyframeEffect ? a.effect.target : null;
        names.add(`${a.constructor.name}:${(a as unknown as { animationName?: string }).animationName ?? a.id}@${t instanceof Element ? (t.getAttribute("data-testid") ?? t.tagName.toLowerCase()) : "?"}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { max, names: [...names] };
  }, ms);
}

/** The computed `transition-duration` (first value, in ms) of an element. */
export function transitionMs(target: Locator): Promise<number> {
  return target.evaluate((el) => {
    const first = getComputedStyle(el).transitionDuration.split(",")[0]!.trim();
    return first.endsWith("ms") ? parseFloat(first) : parseFloat(first) * 1000;
  });
}

/** The computed `animation-duration` (first value, in ms) of an element. */
export function animationMs(target: Locator): Promise<number> {
  return target.evaluate((el) => {
    const first = getComputedStyle(el).animationDuration.split(",")[0]!.trim();
    return first.endsWith("ms") ? parseFloat(first) : parseFloat(first) * 1000;
  });
}

// ---------------------------------------------------------------- console, CSP and navigation

export type PageErrors = {
  /** Console messages of type `error` (CSP refusals included), text cut to 200 chars. */
  consoleErrors: () => string[];
  /** Console lines that mention the Content Security Policy (any level): P10-R4. */
  consoleCsp: () => string[];
  /** `securitypolicyviolation` events counted in the page. */
  violations: () => Promise<number>;
  pageErrors: () => string[];
  reset: () => Promise<void>;
};

/**
 * Collects console errors, CSP console lines, uncaught page errors and `securitypolicyviolation`
 * events. The in-page listener is installed through `page.evaluate` (and for later documents).
 */
export async function collectPageErrors(page: Page): Promise<PageErrors> {
  const install = (): void => {
    const w = window as unknown as { __amCsp?: { n: number } };
    if (w.__amCsp !== undefined) return;
    const state = { n: 0 };
    w.__amCsp = state;
    document.addEventListener("securitypolicyviolation", () => {
      state.n += 1;
    });
  };
  await page.addInitScript(install);
  await page.evaluate(install);
  let errors: string[] = [];
  let csp: string[] = [];
  let thrown: string[] = [];
  page.on("console", (m) => {
    const text = m.text().slice(0, 200);
    if (m.type() === "error") errors.push(text);
    if (/Content Security Policy|Refused to (load|apply|execute|connect|frame)/i.test(text)) csp.push(text);
  });
  page.on("pageerror", (e) => {
    thrown.push(String(e.message).slice(0, 200));
  });
  return {
    consoleErrors: () => [...errors],
    consoleCsp: () => [...csp],
    pageErrors: () => [...thrown],
    violations: () => page.evaluate(() => (window as unknown as { __amCsp?: { n: number } }).__amCsp?.n ?? 0),
    reset: async () => {
      errors = [];
      csp = [];
      thrown = [];
      await page.evaluate(() => {
        const s = (window as unknown as { __amCsp?: { n: number } }).__amCsp;
        if (s) s.n = 0;
      });
    },
  };
}

/** Counts `will-navigate` events of the main window in the main process (phase 1's lock evidence). */
export async function countNavigations(app: ElectronApplication): Promise<() => Promise<number>> {
  await app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { __amNav?: number };
    if (g.__amNav !== undefined) return;
    g.__amNav = 0;
    BrowserWindow.getAllWindows()[0]!.webContents.on("will-navigate", () => {
      g.__amNav = (g.__amNav ?? 0) + 1;
    });
  });
  return () => app.evaluate(() => (globalThis as unknown as { __amNav?: number }).__amNav ?? 0);
}

// ---------------------------------------------------------------- window size (audit, narrow panels)

/**
 * Sets the window's content size through the main process and reads it back from the page
 * (preflight F33): a size the screen clamps fails instead of auditing the wrong size.
 */
export async function setContentSize(app: ElectronApplication, page: Page, width: number, height: number): Promise<{ width: number; height: number }> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      win.setContentSize(size.width, size.height);
    },
    { width, height },
  );
  await expect
    .poll(() => page.evaluate(() => `${window.innerWidth}x${window.innerHeight}`), { timeout: 5_000 })
    .toBe(`${width}x${height}`);
  return page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
}

// ---------------------------------------------------------------- lazy chunks (preflight F16)

/** Library-internal strings: present in katex / mermaid code, never in the app's own modules. */
export const LIBRARY_SIGNATURES = {
  katex: ["KaTeX parse error", "KaTeX_Main"],
  mermaid: ["Syntax error in text", "flowchart-v2"],
} as const;
export type LazyLibrary = keyof typeof LIBRARY_SIGNATURES;

/** The boot set: `index.html`'s entry graph (its scripts, modulepreloads and stylesheets), as asset file names. */
export function bootAssetSet(): Set<string> {
  const html = readFileSync(join(webAssetsDir(), "..", "index.html"), "utf8");
  const out = new Set<string>();
  for (const m of html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)) out.add(basename(m[1]!));
  return out;
}

/** Which lazy libraries an asset's bytes contain (read from the workspace build, byte-identical to the shipped one). */
export function librariesIn(asset: string): LazyLibrary[] {
  let text: string;
  try {
    text = readFileSync(join(webAssetsDir(), asset), "utf8");
  } catch {
    return [];
  }
  return (Object.keys(LIBRARY_SIGNATURES) as LazyLibrary[]).filter((lib) => LIBRARY_SIGNATURES[lib].some((s) => text.includes(s)));
}

/** JS/CSS asset names the page requested (CDP `Network.requestWillBeSent` plus resource timing). */
export async function recordAssetRequests(page: Page): Promise<{ cdp: CDPSession; names: () => Promise<string[]>; reset: () => void }> {
  const cdp = await openCdp(page);
  let seen = new Set<string>();
  cdp.on("Network.requestWillBeSent", (e: { request: { url: string } }) => {
    const m = /\/([^/?#]+\.(?:js|css))(?:[?#].*)?$/.exec(e.request.url);
    if (m) seen.add(m[1]!);
  });
  return {
    cdp,
    names: async () => {
      const timing = await page.evaluate(() => performance.getEntriesByType("resource").map((r) => r.name));
      for (const url of timing) {
        const m = /\/([^/?#]+\.(?:js|css))(?:[?#].*)?$/.exec(url);
        if (m) seen.add(m[1]!);
      }
      return [...seen];
    },
    reset: () => {
      seen = new Set();
    },
  };
}

// ---------------------------------------------------------------- network (review I1)

/** Schemes that never leave the machine as a network request of the page's own content. */
const LOCAL_SCHEMES = /^(file|data|blob|devtools|chrome|chrome-extension|about):/i;

/**
 * Records every request the page attempts (CDP `Network.requestWillBeSent`, which also reports
 * a request the CSP then blocks, with `loadingFailed.blockedReason`), loopback included. The app's
 * own server origin (its RPC socket and media) is the one network origin allowed.
 */
export async function recordNetwork(page: Page): Promise<{ disallowed: () => string[]; all: () => string[]; stop: () => Promise<void> }> {
  const serverUrl = await page.evaluate(() => (window as unknown as { aftermath: { serverUrl: string } }).aftermath.serverUrl);
  const server = new URL(serverUrl);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const urls: string[] = [];
  cdp.on("Network.requestWillBeSent", (e: { request: { url: string } }) => urls.push(e.request.url));
  cdp.on("Network.webSocketCreated", (e: { url: string }) => urls.push(e.url));
  const allowed = (u: string): boolean => {
    if (LOCAL_SCHEMES.test(u)) return true;
    try {
      const parsed = new URL(u);
      return parsed.hostname === server.hostname && parsed.port === server.port;
    } catch {
      return false;
    }
  };
  return {
    all: () => [...urls],
    // Only scheme + host + port leave this helper: a path could carry a canary or a scratch path.
    disallowed: () =>
      urls.filter((u) => !allowed(u)).map((u) => {
        try {
          const p = new URL(u);
          return `${p.protocol}//${p.host}${p.pathname.replace(/[^/]+$/, (n) => n.slice(0, 40))}`;
        } catch {
          return "<unparsable>";
        }
      }),
    stop: async () => {
      await cdp.detach().catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------- misc

/** `Date.now()` taken in the page's frame after `fn` resolves (one rAF), for open/paint timings. */
export function nextFrameAt(page: Page): Promise<number> {
  return page.evaluate(() => new Promise<number>((r) => requestAnimationFrame(() => r(performance.timeOrigin + performance.now()))));
}

/** Leak counters for one page: two forced GCs, then listeners, nodes and heap. */
export { rendererCounters } from "./perf";
export { storedEvents, waitTurnEnd, sendRpc, createThread, addProjectRpc, connected, type StoredEvent, type ThreadView };

/** Prototypes whose live instances `listenerBreakdown` counts (non-node event targets). */
const LISTENER_TARGET_PROTOTYPES = ["MediaQueryList", "AbortSignal", "MessagePort", "BroadcastChannel", "Worker"] as const;
const LISTENER_OBJECT_GROUP = "am-listener-breakdown";

/**
 * Review M1: where the renderer's event listeners are, for a leak test's evidence. Listener types
 * and counts on `window` and `document` (DOMDebugger), and the live instance counts of the
 * non-node event targets in LISTENER_TARGET_PROTOTYPES (Runtime.queryObjects).
 */
export async function listenerBreakdown(page: Page): Promise<Record<string, unknown>> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const out: Record<string, unknown> = {};
    for (const expression of ["window", "document"]) {
      const { result } = await cdp.send("Runtime.evaluate", { expression, objectGroup: LISTENER_OBJECT_GROUP });
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId! });
      const byType: Record<string, number> = {};
      for (const l of listeners) byType[l.type] = (byType[l.type] ?? 0) + 1;
      out[expression] = byType;
    }
    for (const proto of LISTENER_TARGET_PROTOTYPES) {
      const { result } = await cdp.send("Runtime.evaluate", { expression: `typeof ${proto} === "function" ? ${proto}.prototype : null`, objectGroup: LISTENER_OBJECT_GROUP });
      if (result.objectId === undefined) continue;
      const { objects } = await cdp.send("Runtime.queryObjects", { prototypeObjectId: result.objectId, objectGroup: LISTENER_OBJECT_GROUP });
      const { result: len } = await cdp.send("Runtime.callFunctionOn", { objectId: objects.objectId!, functionDeclaration: "function () { return this.length; }", returnByValue: true });
      out[proto] = len.value;
    }
    // The document's whole subtree (shadow roots included): listeners by type on connected nodes.
    {
      const { result } = await cdp.send("Runtime.evaluate", { expression: "document", objectGroup: LISTENER_OBJECT_GROUP });
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId!, depth: -1, pierce: true });
      const byType: Record<string, number> = {};
      for (const l of listeners) byType[l.type] = (byType[l.type] ?? 0) + 1;
      out.subtree = { total: listeners.length, byType };
    }
    // React delegates every event to each container it renders into (the root, and each portal
    // container): one full set of listeners per container. Which elements carry that set names
    // the source of a whole-set growth (a portal container left in the document).
    {
      const { result } = await cdp.send("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const out = [];
          const all = [document.documentElement, ...document.querySelectorAll("*")];
          for (const el of all) {
            if (!Object.keys(el).some((k) => k.startsWith("_reactListening"))) continue;
            const parent = el.parentElement;
            out.push({
              tag: el.tagName.toLowerCase(),
              id: el.id || null,
              testid: el.getAttribute("data-testid"),
              cls: String(el.getAttribute("class") ?? "").slice(0, 80),
              parent: parent === null ? null : parent.tagName.toLowerCase() + (parent.id ? "#" + parent.id : "") + (parent.getAttribute("data-testid") ? "[" + parent.getAttribute("data-testid") + "]" : ""),
              children: el.childElementCount,
              html: el.outerHTML.slice(0, 200),
            });
          }
          return out;
        })()`,
      });
      out.reactContainers = result.value;
    }
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup: LISTENER_OBJECT_GROUP });
    return out;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
