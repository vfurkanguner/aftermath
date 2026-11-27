import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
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
 * Task 6 (phase 4b): SQLite durability level and the boot index. Three tests, all on a real
 * built app and a real seeded database (500 turns, as the owner's big one).
 *  - query-plans-use-indexes: EXPLAIN QUERY PLAN of the verbatim queries of `events.ts`.
 *  - pragmas-applied: what the running server reports for `journal_mode` and `synchronous`.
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

test("query-plans-use-indexes", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { dataDir, threadId, rows } = await seededDataDir();
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const open = db.prepare(OPEN_TURNS_SQL).all() as { threadId: string; turnId: string }[];
    expect(open).toHaveLength(1);
    const turnId = open[0]!.turnId;

    const after = planOf(db, AFTER_SQL, [threadId, 0]);
    const openTurns = planOf(db, OPEN_TURNS_SQL, []);
    const pending = planOf(db, PENDING_SQL, [threadId, turnId]);
    perfReporter.evidence("query-plans-use-indexes", {
      test: "query-plans-use-indexes",
      seededRows: rows,
      index: BOOT_INDEX,
      plans: { after, openTurns, pendingApprovals: pending },
    });

    // Replay: the primary key (thread_id, seq): a seek, no scan, no sorter.
    expect(after).toEqual(["SEARCH messages USING INDEX sqlite_autoindex_messages_1 (thread_id=? AND seq>?)"]);

    // Boot recovery: the outer turn-started scan and the terminal lookup both ride the new index.
    expect(openTurns).toContain(`SEARCH s USING INDEX ${BOOT_INDEX} (type=?)`);
    expect(openTurns).toContain(`SEARCH t USING COVERING INDEX ${BOOT_INDEX} (type=? AND thread_id=? AND turn_id=?)`);
    expect(openTurns.some((d) => d.startsWith("SCAN"))).toBe(false);

    // Both approval queries (the pending request and its resolution) use it too.
    expect(pending).toContain(`SEARCH r USING INDEX ${BOOT_INDEX} (type=? AND thread_id=? AND turn_id=?)`);
    expect(pending).toContain(`SEARCH v USING INDEX ${BOOT_INDEX} (type=? AND thread_id=?)`);
    expect(pending.some((d) => d.startsWith("SCAN"))).toBe(false);
  } finally {
    db.close();
  }
});

test("pragmas-applied", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const launched = await perf(dataDir);
  await connected(launched.page);
  const diag = await serverDiagnostics(launched.page, false);
  await screenshot(launched.page, "pragmas-applied", "connected");
  perfReporter.evidence("pragmas-applied", { test: "pragmas-applied", sqlite: diag.sqlite });
  expect(diag.sqlite).toEqual({ journalMode: WAL_JOURNAL_MODE, synchronous: SYNCHRONOUS_NORMAL });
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
