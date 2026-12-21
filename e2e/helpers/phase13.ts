import { execFileSync } from "node:child_process";
import { serverHeadMigration, undoMigrationsSinceAuth } from "./later-migrations";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page } from "@playwright/test";
import { card, cardDetail, git, launchBoard, makeBoardRepo, openBoardViaKey, readyBoard, workspace } from "./board";
import { storedEvents } from "./phase9";
import { type Launched, makeTempRoot, removeTempRoot } from "./launch";
import { addProject } from "./project";
import { createReporter } from "./report";

/*
 * Phase 13 helpers (kanban Test (e2e) column): the reporter, the board's column contract mirrored
 * from `packages/contracts/src/board.ts` (E2E cannot import the app), the launch/cleanup tracker,
 * and the downgrade of the board migration that adds the column (a database at the previous head).
 * Every launch is phase 6's board launch: the scripted agent, a scratch home and git config, the
 * window hidden. Evidence holds column ids, labels, widths and counts only.
 */

export const PHASE = "phase-13";
export const p13 = createReporter(PHASE);

/** `BOARD_COLUMNS`, in board order (plan Global Constraints). */
export const COLUMNS = ["backlog", "todo", "in_progress", "review", "test", "merge", "done"] as const;
/** `BOARD_COLUMN_LABELS`, sentence case (unslop audit item 4). */
export const COLUMN_LABELS: Readonly<Record<(typeof COLUMNS)[number], string>> = {
  backlog: "Backlog",
  todo: "To do",
  in_progress: "In progress",
  review: "Code Review",
  test: "Test (e2e)",
  merge: "Merge",
  done: "Done",
};
/** The window's minimum width (`apps/desktop/src/window.ts`) and the wide check. */
export const WINDOW_MIN = { width: 960, height: 720 } as const;
export const WINDOW_WIDE = { width: 1440, height: 900 } as const;
/**
 * A column's narrowest width: `.board-column { min-width }` in `apps/web/src/board/board.css`
 * (which names this constant back). `board-six-columns` also reads the computed `min-width` and
 * fails if the two differ, so they cannot drift apart silently.
 */
export const COLUMN_MIN_PX = 240;
/** `START_UNDO_MS`. */
export const START_UNDO_MS = 5_000;
/** A pixel of tolerance for sub-pixel layout. */
export const PX_TOLERANCE = 1;
export const UI_MS = 10_000;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Ruling K-R1: the toast of a move into Test, or of "Run tests again". */
export const testingToast = (title: string): string => `Testing “${title}”…`;
export const RUN_TESTS_AGAIN = "Run tests again";

/** The migration that adds `test` (`0013_board_test_column`) and the one before it. */
export const TEST_COLUMN_MIGRATION_ID = 13;
export const PREVIOUS_HEAD_MIGRATION_ID = 12;
/**
 * The head today: the newest key of the server's migration list (`"00NN_name": …` in
 * `packages/server/src/db/migrations.ts`), read from the source so a later migration does not
 * leave this stale (0016–0018 did).
 */
export const HEAD_MIGRATION_ID = serverHeadMigration();
const DB_FILE = "aftermath.db";

// ---------------------------------------------------------------- tracker

export type P13Tracker = { apps: Launched[]; dirs: string[]; roots: string[] };
export const newP13Tracker = (): P13Tracker => ({ apps: [], dirs: [], roots: [] });

export async function disposeP13(t: P13Tracker): Promise<void> {
  try {
    for (const launched of t.apps.toReversed()) await launched.cleanup().catch(() => undefined);
    for (const dir of t.dirs) rmSync(dir, { recursive: true, force: true });
    for (const root of t.roots) removeTempRoot(root);
  } finally {
    t.apps = [];
    t.dirs = [];
    t.roots = [];
  }
}

/** `env`: what the launch added to the board launch's, kept for a relaunch. */
export type P13Env = {
  launched: Launched;
  page: Page;
  repo: string;
  projectId: string;
  dataDir: string;
  env?: Record<string, string>;
};

/** A fresh data dir, a committed repo added as a project, its board opened with ⌘B. `env` adds to the board launch's (e.g. another fixtures dir). */
export async function setupP13(
  t: P13Tracker,
  env: Record<string, string> = {},
  makeRepo: () => string = makeBoardRepo,
): Promise<P13Env> {
  const { root, dataDir } = makeTempRoot();
  t.roots.push(root);
  const repo = makeRepo();
  t.dirs.push(dirname(repo));
  const launched = await launchBoard({ dataDir, env });
  t.apps.push(launched);
  await addProject(launched, repo);
  const page = launched.page;
  const projectId = (await workspace(page)).projects[0]!.project.id;
  await openBoardViaKey(page, projectId);
  return { launched, page, repo, projectId, dataDir, env };
}

/** Closes the app (the database is then free for a direct write). */
export async function closeP13(t: P13Tracker, e: P13Env): Promise<void> {
  await e.launched.app.close();
  t.apps = t.apps.filter((a) => a !== e.launched);
}

/** Launches again on the same data dir and waits for the project's board (reopened by ⌘B if the layout did not restore it). */
export async function relaunchP13(t: P13Tracker, e: P13Env): Promise<P13Env> {
  if (t.apps.includes(e.launched)) await closeP13(t, e);
  const launched = await launchBoard({ dataDir: e.dataDir, env: e.env ?? {} });
  t.apps.push(launched);
  const page = launched.page;
  const restored = await readyBoard(page, e.projectId)
    .waitFor({ timeout: UI_MS })
    .then(() => true)
    .catch(() => false);
  if (!restored) await openBoardViaKey(page, e.projectId);
  return { ...e, launched, page };
}

export const setWindowSize = (e: P13Env, size: { width: number; height: number }): Promise<void> =>
  e.launched.app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setSize(s.width, s.height), size);

// ---------------------------------------------------------------- board

export async function idOf(page: Page, title: string): Promise<string> {
  await expect(card(page, title)).toHaveCount(1, { timeout: UI_MS });
  return (await card(page, title).getAttribute("data-card-id"))!;
}

export const waitColumn = (page: Page, title: string, col: string, ms = UI_MS): Promise<void> =>
  expect(card(page, title)).toHaveAttribute("data-column", col, { timeout: ms });

/** The board's columns as rendered: id, header label, width, and whether the label is clipped. */
export type ColumnFacts = { id: string | null; label: string; width: number; minWidth: number; labelClipped: boolean };
export const columnFacts = (board: Locator): Promise<ColumnFacts[]> =>
  board.locator('[data-testid="board-column"]').evaluateAll((els) =>
    els.map((el) => {
      const h = el.querySelector("h3");
      return {
        id: el.getAttribute("data-column"),
        label: (h?.textContent ?? "").trim(),
        width: el.getBoundingClientRect().width,
        minWidth: Number.parseFloat(getComputedStyle(el).minWidth),
        labelClipped: h === null ? true : h.scrollWidth > h.clientWidth + 1,
      };
    }),
  );

/** The column strip's sideways overflow (0 when every column fits). */
export const stripOverflow = (page: Page): Promise<number> =>
  page.getByTestId("board-columns").evaluate((el) => Math.max(0, el.scrollWidth - el.clientWidth));

// ---------------------------------------------------------------- downgrade

/** The `cards` table exactly as the previous head left it (0006, plus 0009's `account_id`). */
const CARDS_PREVIOUS = `CREATE TABLE cards_prev (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL CHECK (column_id IN ('backlog','todo','in_progress','review','done')),
    rank TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content_rev INTEGER NOT NULL DEFAULT 0,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
    slug TEXT,
    attention TEXT CHECK (attention IN ('interrupted','failed')),
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT 'claude-default',
    UNIQUE (project_id, column_id, rank),
    UNIQUE (project_id, slug)
  )`;
const CARD_COLUMNS =
  "id, project_id, column_id, rank, title, description, content_rev, agent, model, permission_mode, thread_id, slug, attention, last_error, created_at, updated_at, account_id";

export type Downgrade = { cardsRebuilt: boolean; cardsKept: number; triggersKept: number; ledgerRowsRemoved: number };

/**
 * The database as it was at the previous head (12): `cards` rebuilt with the five-column and
 * two-attention CHECKs (its rows kept; a card in `test` or with a test attention cannot exist
 * there and fails the downgrade), its search triggers re-created from their stored SQL, and the
 * ledger rows from 13 on deleted. Foreign keys are off (the app is closed), so the drop cascades
 * nothing. Idempotent: a database already at 12 only loses ledger rows it does not have.
 */
export function downgradeTo0012(dataDir: string): Downgrade {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      // 0016 and later run again at the next boot: their objects go too. First, so the rebuild
      // below re-creates only indexes and triggers of the older `cards` (0055's `cards_parent`
      // names `parent_id`, which the older shape does not have).
      undoMigrationsSinceAuth(db);
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'").get() as { sql: string }).sql;
      const hasTest = sql.includes("'test'");
      let cardsKept = 0;
      let triggersKept = 0;
      if (hasTest) {
        const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'cards'").all() as { sql: string }[];
        const indexes = db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cards' AND sql IS NOT NULL")
          .all() as { sql: string }[];
        db.exec(CARDS_PREVIOUS);
        cardsKept = Number(db.prepare(`INSERT INTO cards_prev (${CARD_COLUMNS}) SELECT ${CARD_COLUMNS} FROM cards`).run().changes);
        db.exec("DROP TABLE cards");
        db.exec("ALTER TABLE cards_prev RENAME TO cards");
        for (const i of indexes) db.exec(i.sql);
        for (const t of triggers) db.exec(t.sql);
        triggersKept = triggers.length;
      }
      const ledgerRowsRemoved = Number(
        db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id >= ?").run(TEST_COLUMN_MIGRATION_ID).changes,
      );
      const violations = db.prepare("PRAGMA foreign_key_check").all();
      if (violations.length > 0) throw new Error(`downgradeTo0012: ${violations.length} foreign key violations`);
      db.exec("COMMIT");
      return { cardsRebuilt: hasTest, cardsKept, triggersKept, ledgerRowsRemoved };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/**
 * One finished run row for `cardId` (the app closed), so the rebuild of `cards` must carry its
 * runs through the drop's cascade. Returns the run id.
 */
export function seedFinishedRun(dataDir: string, cardId: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    const id = `seeded-run-${cardId}`;
    const at = new Date().toISOString();
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, requested_at, started_at, ended_at)
       VALUES (?, ?, 1, 'first', 'completed', 'seeded', '', 0, ?, ?, ?)`,
    ).run(id, cardId, at, at, at);
    return id;
  } finally {
    db.close();
  }
}

/** Sets a card's worktree row state directly (the app closed), e.g. `removal-failed`. */
export function setCardWorktreeState(dataDir: string, cardId: string, state: string): number {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    return Number(db.prepare("UPDATE worktrees SET state = ? WHERE card_id = ?").run(state, cardId).changes);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- test runs (Task 2)

const here = dirname(fileURLToPath(import.meta.url));
/** Phase 13's scripted-agent fixtures: `e2e-pass`/`e2e-fail`/`e2e-hang` write a test file, `e2e-probe` drives the turn's e2e MCP server. */
export const P13_FIXTURES_DIR = resolve(here, "../fixtures/agent/phase-13");
/** The fixture web project: a Vite page, `e2e` + `@e2e-dev/web` installed, a locator-only suite. */
export const E2E_PROJECT_DIR = resolve(here, "../fixtures/e2e-web");
/** The engine's browsers live beside the fixture (gitignored), never under any HOME. */
export const E2E_BROWSERS_DIR = join(E2E_PROJECT_DIR, ".browsers");
const E2E_PROJECT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "index.html",
  "e2e.config.ts",
  "vite.config.mjs",
  "tests/home.e2e.ts",
  "tools/fake-report.mjs",
  "tools/plan-suite.mjs",
  "tools/playwright-shaped.mjs",
] as const;
const INSTALL_LOCK = "/tmp/aftermath-install.lock";
/** Spec copy (plan Global Constraints). */
export const COPY_TESTS_FAILED = "Tests failed";
/** A Test card waiting for a test slot while one test run holds it (`board.maxTestRuns` set to 1). */
export const COPY_WAITING_TEST = "Waiting for a test slot (1 running)";
/** A Test card whose test-writing turn waits for an agent slot. */
export const COPY_WAITING_AGENT_SLOT = "Waiting for an agent slot";
/** A Test card whose project's App URL serves another card's test run. */
export const COPY_WAITING_APP_URL = "Waiting for the App URL (another test run uses it)";
/** The same as `COPY_WAITING_TEST` with `n` test runs holding a slot. */
export const copyWaitingTestSlot = (n: number): string => `Waiting for a test slot (${n} running)`;
/** A Test card whose whole-suite run waits for the one whole-suite slot (owner 2026-12-08). */
export const COPY_WAITING_WHOLE_SUITE = "Waiting for the whole-suite slot (1 running)";
export const COPY_SET_UP_E2E = "Set up e2e for this project";
/** `test-run.ts` copy (review I2). */
export const COPY_APP_URL_BUSY = "Something else is already serving the App URL.";
/** Under the data dir: one folder per test run with its kept report (review I4b). */
export const TEST_REPORTS_DIR = "test-reports";
export const SUITE_PIDS_FILE = "suite-pids";
/** A test run (agent turn plus the suite: browser start, a dev server, two tests) ends within this. */
export const TEST_RUN_MS = 120_000;

/**
 * The fixture's dependencies, installed once into `e2e/fixtures/e2e-web/node_modules` (frozen
 * lockfile, pnpm, under the shared install lock). No-op when already there.
 */
export function ensureE2eProjectInstalled(): void {
  if (!existsSync(join(E2E_PROJECT_DIR, "node_modules", ".bin", "e2e"))) {
    execFileSync("/usr/bin/lockf", ["-k", INSTALL_LOCK, "pnpm", "install", "--ignore-workspace", "--frozen-lockfile"], {
      cwd: E2E_PROJECT_DIR,
      stdio: "ignore",
    });
  }
  // Ruling K-R13: the fixture's suite runs WebKit (a sandboxed card thread's only browser), into
  // the fixture's own browsers dir, never under any HOME.
  const browsers = existsSync(E2E_BROWSERS_DIR) ? readdirSync(E2E_BROWSERS_DIR) : [];
  if (!browsers.some((name) => name.startsWith(WEBKIT_DIR_PREFIX))) {
    execFileSync("/usr/bin/lockf", ["-k", INSTALL_LOCK, "node", PLAYWRIGHT_CLI, "install", "webkit"], {
      cwd: E2E_PROJECT_DIR,
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: E2E_BROWSERS_DIR },
      stdio: "ignore",
    });
  }
}
/** `@e2e-dev/web`'s Playwright, its CLI (the version its engine launches). */
const PLAYWRIGHT_CLI = join("node_modules", ".pnpm", "playwright-core@1.65.1", "node_modules", "playwright-core", "cli.js");
const WEBKIT_DIR_PREFIX = "webkit-";

/**
 * A committed repo holding the fixture project. `node_modules` is a committed symlink to the
 * fixture's installed one, so a card worktree (a fresh checkout) can run the suite without an
 * install. `.e2e/` is ignored like `e2e init` would.
 */
export function makeE2eRepo(opts: { folder?: string; env?: Record<string, string> } = {}): string {
  ensureE2eProjectInstalled();
  const parent = mkdtempSync(join(tmpdir(), "aftermath-repo-"));
  const repo = mkdtempSync(join(parent, "proj-"));
  git(repo, "init", "-q");
  // `folder`: the project sits in a package folder of the repo (review M5, a monorepo).
  const root = opts.folder === undefined ? repo : join(repo, opts.folder);
  for (const file of E2E_PROJECT_FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(E2E_PROJECT_DIR, file), join(root, file));
  }
  symlinkSync(join(E2E_PROJECT_DIR, "node_modules"), join(root, "node_modules"));
  // `.vite-cache/`: the fixture's Vite cache (`vite.config.mjs` keeps it in the project), ignored
  // as a real project ignores it, so a suite's own cache is never the card's change (C0 §4).
  writeFileSync(join(repo, ".gitignore"), ".e2e/\n.vite-cache/\n");
  // K-R13 hardening: a sandboxed suite gets a minimal env plus the project's own declared env
  // (`e2e.env` beside the config), never the server's: the fixture's switches are declared there.
  if (opts.env !== undefined && Object.keys(opts.env).length > 0) {
    writeFileSync(join(root, E2E_ENV_FILE), Object.entries(opts.env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** A scratch dir every e2e process loading the fixture config writes its env snapshot into. */
export function makeProbeDir(t: P13Tracker): string {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-probe-"));
  t.dirs.push(dir);
  return dir;
}

export type E2eProbe = {
  pid: number;
  ppid: number;
  argv: string[];
  E2E_TELEMETRY_DISABLED: string | null;
  DO_NOT_TRACK: string | null;
  /** AFT-599: the board's per-run id the process got (absent from older probes). */
  AFTERMATH_RUN_ID?: string | null;
  /** K-R13 hardening: the env names (never values) the process got. */
  envKeys?: string[];
};
export const readProbes = (dir: string): E2eProbe[] =>
  readdirSync(dir)
    .filter((f) => f.startsWith("e2e-") && f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as E2eProbe);

/** The launch env of a test-run test: phase 13's fixtures, the fixture's browsers. */
export const e2eLaunchEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  AFTERMATH_TEST_SCRIPTED_AGENT: P13_FIXTURES_DIR,
  PLAYWRIGHT_BROWSERS_PATH: E2E_BROWSERS_DIR,
  ...extra,
});

/** `setupP13` on the fixture web project. */
export const setupP13E2e = (t: P13Tracker, env: Record<string, string> = {}): Promise<P13Env> =>
  setupP13(t, e2eLaunchEnv(env), () => makeE2eRepo({ env: fixtureEnv(env) }));

/** The project's declared env file (K-R13 hardening): `KEY=VALUE` lines the suite gets. */
export const E2E_ENV_FILE = "e2e.env";
const FIXTURE_ENV_PREFIX = "FIXTURE_";
/** The fixture's own switches (`FIXTURE_*`): declared by the project, so a sandboxed suite gets them. */
export const fixtureEnv = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith(FIXTURE_ENV_PREFIX)));

export type TestReportView = {
  passed: number;
  failed: number;
  durationMs: number;
  failures: { name: string; message: string; screenshot?: string }[];
  failuresOmitted?: number;
  reportPath?: string;
  /** Owner 2026-12-08: the slot the suite ran in, its workers and its queue wait. */
  slot?: "test" | "whole-suite";
  workers?: number;
  queuedMs?: number;
};

/** Whether a process is alive (signal 0). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A free loopback port (bound, then released). */
export function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => ok(port));
    });
  });
}

/** Whether something accepts connections on `127.0.0.1:port`. */
export function listening(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      ok(true);
    });
    socket.once("error", () => ok(false));
  });
}

/** The pids listening on `port` (lsof), possibly none. */
export function listenerPids(port: number): number[] {
  try {
    return execFileSync("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

/** Facts about the stored schema and rows, read with the app closed. */
export type SchemaFacts = {
  maxMigration: number;
  cardsAllowTest: boolean;
  cardsAllowTestAttention: boolean;
  cardTriggers: string[];
  foreignKeyViolations: number;
  cards: number;
  cardRuns: number;
  worktreesLinked: number;
};
export function schemaFacts(dataDir: string): SchemaFacts {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'").get() as { sql: string }).sql;
    const count = (q: string) => Number((db.prepare(q).get() as { n: number }).n);
    return {
      maxMigration: count("SELECT MAX(migration_id) AS n FROM effect_sql_migrations"),
      cardsAllowTest: sql.includes("'test'"),
      cardsAllowTestAttention: sql.includes("'tests-failed'") && sql.includes("'test-error'"),
      cardTriggers: (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'cards' ORDER BY name").all() as { name: string }[]).map(
        (r) => r.name,
      ),
      foreignKeyViolations: db.prepare("PRAGMA foreign_key_check").all().length,
      cards: count("SELECT COUNT(*) AS n FROM cards"),
      cardRuns: count("SELECT COUNT(*) AS n FROM card_runs"),
      worktreesLinked: count("SELECT COUNT(*) AS n FROM worktrees WHERE card_id IS NOT NULL"),
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- card detail (shared by specs)

export type P13Detail = Awaited<ReturnType<typeof cardDetail>> & {
  testReport: TestReportView | null;
  card: { waitingFor: string | null; threadId: string | null; badge: string | null };
};
/** `GetCard`, with the phase-13 fields typed. */
export const detailOf = async (e: P13Env, id: string): Promise<P13Detail> => (await cardDetail(e.page, id)) as P13Detail;
/** A card's runs, oldest first, as `kind:state`. */
export const runsOf = async (e: P13Env, id: string): Promise<string[]> => (await detailOf(e, id)).runs.map((r) => `${r.kind}:${r.state}`);

/** The user messages of a thread, oldest first (the prompts the board sent). */
export const prompts = (e: P13Env, threadId: string): string[] =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "user-message")
    .map((ev) => String(ev.body.text ?? ""));
