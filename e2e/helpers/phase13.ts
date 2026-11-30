import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page } from "@playwright/test";
import { card, launchBoard, makeBoardRepo, openBoardViaKey, readyBoard, workspace } from "./board";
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
export const COLUMNS = ["backlog", "todo", "in_progress", "review", "test", "done"] as const;
/** `BOARD_COLUMN_LABELS`, sentence case (unslop audit item 4). */
export const COLUMN_LABELS: Readonly<Record<(typeof COLUMNS)[number], string>> = {
  backlog: "Backlog",
  todo: "To do",
  in_progress: "In progress",
  review: "Review",
  test: "Test (e2e)",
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
export const COLUMN_MIN_PX = 180;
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

export type P13Env = { launched: Launched; page: Page; repo: string; projectId: string; dataDir: string };

/** A fresh data dir, a committed repo added as a project, its board opened with ⌘B. `env` adds to the board launch's (e.g. another fixtures dir). */
export async function setupP13(t: P13Tracker, env: Record<string, string> = {}): Promise<P13Env> {
  const { root, dataDir } = makeTempRoot();
  t.roots.push(root);
  const repo = makeBoardRepo();
  t.dirs.push(dirname(repo));
  const launched = await launchBoard({ dataDir, env });
  t.apps.push(launched);
  await addProject(launched, repo);
  const page = launched.page;
  const projectId = (await workspace(page)).projects[0]!.project.id;
  await openBoardViaKey(page, projectId);
  return { launched, page, repo, projectId, dataDir };
}

/** Closes the app (the database is then free for a direct write). */
export async function closeP13(t: P13Tracker, e: P13Env): Promise<void> {
  await e.launched.app.close();
  t.apps = t.apps.filter((a) => a !== e.launched);
}

/** Launches again on the same data dir and waits for the project's board (reopened by ⌘B if the layout did not restore it). */
export async function relaunchP13(t: P13Tracker, e: P13Env): Promise<P13Env> {
  if (t.apps.includes(e.launched)) await closeP13(t, e);
  const launched = await launchBoard({ dataDir: e.dataDir });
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
