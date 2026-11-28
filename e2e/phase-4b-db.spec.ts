import { rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { undoAccountsMigration } from "./helpers/accounts-migration";
import { sendIn } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { seedMediaRepo } from "./helpers/media";
import { addProject, makeGitRepo } from "./helpers/project";
import {
  POLL_INTERVAL_MS,
  clockOffset,
  launchPerf,
  medianOf,
  perfConditions,
  perfEvidence,
  perfReporter,
  serverDiagnostics,
  serverStartedAt,
} from "./helpers/perf";
import { LONG_THREAD_SEED, onlyProjectId, seedLongThread, seedOpenTurn } from "./helpers/seed";

/*
 * Task 6 (phase 4b): SQLite durability level and the boot index. Four tests, all on a real
 * built app and a real seeded database (500 turns, as the owner's big one).
 *  - query-plans-use-indexes: EXPLAIN QUERY PLAN of the verbatim queries of `events.ts`.
 *  - pragmas-applied: what the running server reports for `journal_mode`, `synchronous` and
 *    `journal_size_limit`, and that an idle app checkpoints its WAL back to 0 bytes.
 *  - boot-recovers-open-turn: the open turn is interrupted exactly once, and the boot time
 *    with that DB is measured (`launchToConnectedSeededMs`, the same definition as perf-startup).
 */

const { screenshot, record, writeReport } = perfReporter;
const DB_FILE = "aftermath.db";
const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 180_000;
const BOOT_ROUNDS = 5;
const INTERRUPTED_BY_RESTART = "Interrupted — the app restarted";
const WAL_JOURNAL_MODE = "wal";
/** SQLite's `PRAGMA synchronous` numbering: 0 OFF, 1 NORMAL, 2 FULL. */
const SYNCHRONOUS_NORMAL = 1;
/** Mirrors of the server's `JOURNAL_SIZE_LIMIT_BYTES` (db/client.ts) and `WAL_CHECKPOINT_EVERY_MS` (chat/hub.ts). */
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const WAL_CHECKPOINT_EVERY_MS = 30_000;
const BOOT_INDEX = "messages_type_thread_turn";

// The three queries below are copied verbatim from `packages/server/src/db/events.ts`.
const AFTER_SQL = `SELECT thread_id AS threadId, seq, turn_id AS turnId, at, body
         FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`;
const OPEN_TURNS_SQL = `
      SELECT s.thread_id AS threadId, s.turn_id AS turnId
      FROM messages s
      WHERE s.type = 'turn-started'
        AND NOT EXISTS (
          SELECT 1 FROM messages t
          WHERE t.thread_id = s.thread_id AND t.turn_id = s.turn_id
            AND t.type IN ('turn-completed', 'turn-failed', 'turn-interrupted'))
      ORDER BY s.thread_id, s.seq`;
const PENDING_SQL = `
        SELECT json_extract(r.body, '$.requestId') AS requestId
        FROM messages r INDEXED BY messages_type_thread_turn
        WHERE r.thread_id = ? AND r.turn_id = ?
          AND r.type = 'approval-request'
          AND NOT EXISTS (
            SELECT 1 FROM messages v
            WHERE v.thread_id = r.thread_id AND v.type = 'approval-resolved'
              AND json_extract(v.body, '$.requestId') = json_extract(r.body, '$.requestId'))
        ORDER BY r.seq`;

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

async function perf(dataDir: string): Promise<Launched> {
  const launched = await launchPerf({ dataDir });
  apps.push(launched);
  return launched;
}

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

/** A data dir holding a 500-turn thread and a turn the engine started and never ended. The app is closed. */
async function seededDataDir(): Promise<{ dataDir: string; threadId: string; rows: number; conditions: Awaited<ReturnType<typeof perfConditions>> }> {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const path = makeGitRepo();
  tempDirs.push(dirname(path));
  seedMediaRepo(path);
  const setup = await perf(dataDir);
  await connected(setup.page);
  await addProject(setup, path);
  const conditions = await perfConditions(setup.page);
  await setup.app.close();
  const { threadId, rows } = seedLongThread(dataDir, { projectId: onlyProjectId(dataDir), ...LONG_THREAD_SEED });
  seedOpenTurn(dataDir, threadId);
  return { dataDir, threadId, rows, conditions };
}

/** The `detail` column of every plan row, nothing else. */
function planOf(db: DatabaseSync, sql: string, params: (string | number)[]): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
  return rows.map((r) => r.detail);
}

type Plans = { after: string[]; openTurns: string[]; pendingApprovals: string[] };

/** The three plans' `detail` rows from the running app's own SQLite (Electron's Node), read-only. */
async function plansInElectron(
  launched: Launched,
  dbFile: string,
  threadId: string,
  turnId: string,
): Promise<{ sqliteVersion: string; plans: Plans }> {
  return launched.app.evaluate(
    (_electron, arg) => {
      const { DatabaseSync: Db } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
      const db = new Db(arg.dbFile, { readOnly: true });
      try {
        const plan = (sql: string, params: (string | number)[]) =>
          (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
        const version = (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
        return {
          sqliteVersion: version,
          plans: {
            after: plan(arg.afterSql, [arg.threadId, 0]),
            openTurns: plan(arg.openTurnsSql, []),
            pendingApprovals: plan(arg.pendingSql, [arg.threadId, arg.turnId]),
          },
        };
      } finally {
        db.close();
      }
    },
    { dbFile, threadId, turnId, afterSql: AFTER_SQL, openTurnsSql: OPEN_TURNS_SQL, pendingSql: PENDING_SQL },
  );
}

/** What matters of a plan, not SQLite's exact wording: seeks on the right index, and no SCAN. */
function expectIndexedPlans(plans: Plans): void {
  const idx = (d: string) => new RegExp(`USING (COVERING )?INDEX ${BOOT_INDEX}\\b`).test(d);
  expect(plans.after.some((d) => /SEARCH .* USING (COVERING )?INDEX sqlite_autoindex_messages_1 \(thread_id=\? AND seq>\?\)/.test(d))).toBe(true);
  expect(plans.after.some((d) => d.startsWith("SCAN"))).toBe(false);
  // Boot recovery: the outer turn-started scan and the terminal lookup both ride the new index.
  expect(plans.openTurns.some((d) => /^SEARCH s /.test(d) && idx(d) && d.includes("type=?"))).toBe(true);
  expect(plans.openTurns.some((d) => /^SEARCH t /.test(d) && idx(d))).toBe(true);
  expect(plans.openTurns.some((d) => d.startsWith("SCAN"))).toBe(false);
  // Both approval queries (the pending request and its resolution) use it too.
  expect(plans.pendingApprovals.some((d) => /^SEARCH r /.test(d) && idx(d))).toBe(true);
  expect(plans.pendingApprovals.some((d) => /^SEARCH v /.test(d) && idx(d))).toBe(true);
  expect(plans.pendingApprovals.some((d) => d.startsWith("SCAN"))).toBe(false);
}

test("query-plans-use-indexes", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { dataDir, threadId, rows } = await seededDataDir();
  const dbFile = join(dataDir, DB_FILE);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  let turnId: string;
  let runner: Plans;
  let runnerVersion: string;
  try {
    const open = db.prepare(OPEN_TURNS_SQL).all() as { threadId: string; turnId: string }[];
    expect(open).toHaveLength(1);
    turnId = open[0]!.turnId;
    runner = {
      after: planOf(db, AFTER_SQL, [threadId, 0]),
      openTurns: planOf(db, OPEN_TURNS_SQL, []),
      pendingApprovals: planOf(db, PENDING_SQL, [threadId, turnId]),
    };
    runnerVersion = (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
  } finally {
    db.close();
  }
  // The shipped server runs in Electron's Node: its SQLite is the one whose plans count.
  const launched = await perf(dataDir);
  await connected(launched.page);
  const electron = await plansInElectron(launched, dbFile, threadId, turnId);
  await screenshot(launched.page, "query-plans-use-indexes", "connected");
  perfReporter.evidence("query-plans-use-indexes", {
    test: "query-plans-use-indexes",
    seededRows: rows,
    index: BOOT_INDEX,
    sqliteVersions: { electron: electron.sqliteVersion, testRunnerNode: runnerVersion },
    plansElectron: electron.plans,
    plansTestRunner: runner,
  });
  expectIndexedPlans(electron.plans);
  expectIndexedPlans(runner);
});

/**
 * The database as it was at schema 0003: no boot index and nothing a later migration added
 * (0005's usage projection, 0006's kanban tables), no ledger row from 0004 on. The app is closed.
 * The migrator runs only ids above the highest recorded one, so a ledger that kept 0005 or 0006
 * would skip 0004. A table a later migration adds must be dropped here too, or its migration
 * fails with "table already exists" on the upgrade boot. Phase 9's 0009 adds columns to `threads`,
 * which survives here, so 0009 is undone first (pre-flight A9): its re-run would fail on a duplicate column.
 */
function downgradeTo0003(dataDir: string): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    undoAccountsMigration(db);
    db.exec(`DROP INDEX ${BOOT_INDEX}`);
    db.exec("DROP TRIGGER IF EXISTS messages_usage_ai");
    for (const table of ["usage_models", "usage_turns", "thread_usage", "rate_limits", "usage_backfill_queue"]) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    // 0006's kanban tables, children first (its indexes go with their tables).
    for (const table of ["card_attachments", "card_runs", "worktrees", "cards", "settings"]) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    db.exec("DELETE FROM effect_sql_migrations WHERE migration_id >= 4");
  } finally {
    db.close();
  }
}

const hasBootIndex = (dataDir: string): boolean => {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const idx = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name = ?").get(BOOT_INDEX) as {
      n: number;
    };
    const ledger = db
      .prepare("SELECT COUNT(*) AS n FROM effect_sql_migrations WHERE migration_id = 4")
      .get() as { n: number };
    return Number(idx.n) === 1 && Number(ledger.n) === 1;
  } finally {
    db.close();
  }
};

test("upgrade-path-builds-index", async () => {
  test.setTimeout(TEST_TIMEOUT_MS * 2);
  const { dataDir, threadId, rows, conditions } = await seededDataDir();
  expect(hasBootIndex(dataDir)).toBe(true);

  const bootOnce = async (): Promise<{ serverReadyMs: number; connectedMs: number }> => {
    const launched = await perf(dataDir);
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
    const offset = await clockOffset(page);
    const readyAt = await serverStartedAt(page);
    const result = { serverReadyMs: readyAt - launchedAt, connectedMs: connectedAt - offset - launchedAt };
    await launched.app.close();
    return result;
  };

  // Steady state: index already there, one open turn to recover.
  const steady = await bootOnce();
  // Upgrade: the same rows at schema 0003, so 0004 builds its index over real data at boot.
  seedOpenTurn(dataDir, threadId);
  downgradeTo0003(dataDir);
  expect(hasBootIndex(dataDir)).toBe(false);
  const upgrade = await bootOnce();
  expect(hasBootIndex(dataDir)).toBe(true);

  const migrationCostMs = upgrade.serverReadyMs - steady.serverReadyMs;
  perfEvidence(
    "upgrade-path-builds-index",
    [{ steady, upgrade }],
    {
      seededRows: rows,
      steadyServerReadyMs: steady.serverReadyMs,
      upgradeServerReadyMs: upgrade.serverReadyMs,
      // A one-time cost (the first boot after upgrade), not a per-boot one.
      oneTimeMigrationCostMs: migrationCostMs,
    },
    conditions,
  );
  expect(Number.isFinite(migrationCostMs)).toBe(true);
});

test("pragmas-applied", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const launched = await perf(dataDir);
  const { page } = launched;
  await connected(page);
  const diag = await serverDiagnostics(page, false);
  await screenshot(page, "pragmas-applied", "connected");

  // An idle app checkpoints and truncates its WAL (final review M6): one turn writes into it,
  // then, with nothing running, the `-wal` file goes back to 0 bytes within a checkpoint period.
  const repoPath = makeGitRepo();
  tempDirs.push(dirname(repoPath));
  await addProject(launched, repoPath);
  const draft = page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
  await expect(draft).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await sendIn(draft, "echo wal");
  await expect(page.getByTestId("message-assistant").last()).toHaveText("You said: echo wal", { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  const walFile = join(dataDir, `${DB_FILE}-wal`);
  const walAfterTurnBytes = statSync(walFile).size;
  const truncatedAfter = Date.now();
  await expect
    .poll(() => statSync(walFile).size, { timeout: WAL_CHECKPOINT_EVERY_MS * 2 + UI_TIMEOUT_MS })
    .toBe(0);
  const walTruncatedMs = Date.now() - truncatedAfter;
  const idle = await serverDiagnostics(page, false);
  await screenshot(page, "pragmas-applied", "wal-truncated");

  perfReporter.evidence("pragmas-applied", {
    test: "pragmas-applied",
    sqlite: diag.sqlite,
    walAfterTurnBytes,
    walTruncatedMs,
    walCheckpoints: idle.sqlite.walCheckpoints,
  });
  expect(diag.sqlite).toEqual({
    journalMode: WAL_JOURNAL_MODE,
    synchronous: SYNCHRONOUS_NORMAL,
    journalSizeLimit: JOURNAL_SIZE_LIMIT_BYTES,
    walCheckpoints: 0,
  });
  expect(walAfterTurnBytes).toBeGreaterThan(0);
  expect(idle.sqlite.walCheckpoints).toBeGreaterThanOrEqual(1);
});

test("boot-recovers-open-turn", async () => {
  test.setTimeout(TEST_TIMEOUT_MS * 2);
  const { dataDir, threadId, rows, conditions } = await seededDataDir();

  type Round = { round: number; serverReadyMs: number; connectedMs: number };
  const timed: Round[] = [];
  for (let round = 0; round < BOOT_ROUNDS; round++) {
    // Round 0 keeps the open turn seededDataDir wrote; every later round writes a fresh one.
    if (round > 0) seedOpenTurn(dataDir, threadId);
    const launched = await perf(dataDir);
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
    const offset = await clockOffset(page);
    const readyAt = await serverStartedAt(page);
    timed.push({ round, serverReadyMs: readyAt - launchedAt, connectedMs: connectedAt - offset - launchedAt });

    if (round === 0) {
      // The recovered turn shows phase 2's interrupted marker exactly once.
      await page.getByTestId("thread-row").click();
      await expect(page.getByTestId("turn-interrupted")).toHaveText(INTERRUPTED_BY_RESTART, { timeout: UI_TIMEOUT_MS });
      await expect(page.getByTestId("turn-interrupted")).toHaveCount(1);
      await screenshot(page, "boot-recovers-open-turn", "interrupted-once");
      expect(launched.output()).toContain("[server] recovered 1 interrupted turn(s)");
    }
    await launched.app.close();
  }

  // No turn is left open, and each of the five boots interrupted exactly the turn it was handed.
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const open = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages s WHERE s.type = 'turn-started' AND NOT EXISTS (
           SELECT 1 FROM messages t WHERE t.thread_id = s.thread_id AND t.turn_id = s.turn_id
             AND t.type IN ('turn-completed', 'turn-failed', 'turn-interrupted'))`,
      )
      .get() as { n: number };
    const interrupted = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE type = 'turn-interrupted'").get() as {
      n: number;
    };
    expect(Number(open.n)).toBe(0);
    expect(Number(interrupted.n)).toBe(BOOT_ROUNDS);
  } finally {
    db.close();
  }

  const metrics = {
    launchToServerReadyMs: medianOf(timed, (t) => t.serverReadyMs),
    launchToConnectedSeededMs: medianOf(timed, (t) => t.connectedMs),
    seededRows: rows,
  };
  perfEvidence("boot-recovers-open-turn", timed, metrics, conditions);
  expect(metrics.launchToConnectedSeededMs).not.toBeNull();
  expect(Number.isFinite(metrics.launchToConnectedSeededMs)).toBe(true);
});
