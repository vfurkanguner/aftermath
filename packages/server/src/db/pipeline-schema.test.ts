import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "./card-runs.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";
import * as Worktrees from "./worktrees.js";

/** Kanban agent pipeline (Task 1): migration 0024 and its accessors. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

/** The database as the previous head (0023) left it, with foreign keys on as the app runs it. */
const bootBefore0024 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0024"));
  const pragmas = Layer.effectDiscard(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA foreign_keys = ON`),
  );
  const connected = Layer.provideMerge(pragmas, SqliteClient.layer({ filename: join(dataDir, DB_FILE) }));
  const layer = Layer.provideMerge(SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }), connected);
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const seedCard = (dataDir: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const card = yield* Cards.insert({
      id: "card-1",
      projectId: project.id,
      column: "todo",
      rank: "a0",
      title: "t",
      description: "",
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
    });
    return { projectId: project.id, cardId: card.id };
  });

const insertRun = (id: string, cardId: string, kind: CardRuns.CardRunRow["kind"]) =>
  CardRuns.insert({
    id,
    cardId,
    kind,
    state: "pending",
    fromColumn: null,
    fromRank: null,
    titleSnapshot: "t",
    descriptionSnapshot: "",
    contentRev: 0,
  });

const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);

test("0024 accepts the new attention flags", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      yield* Cards.setAttention(cardId, "review-error", "x");
      const first = yield* Cards.get(cardId);
      yield* Cards.setAttention(cardId, "rounds-exhausted", "x");
      const second = yield* Cards.get(cardId);
      return { first, second };
    }),
  );
  expect(Option.getOrThrow(out.first).attention).toBe("review-error");
  expect(Option.getOrThrow(out.second).attention).toBe("rounds-exhausted");
  expect(Option.getOrThrow(out.second).autoRounds).toBe(0);
});

test("auto rounds round-trip", async () => {
  const dir = freshDir();
  const card = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      yield* Cards.setAutoRounds(cardId, 2);
      return yield* Cards.get(cardId);
    }),
  );
  expect(Option.getOrThrow(card).autoRounds).toBe(2);
});

test("a review run's thread resolves to the card's worktree", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const { projectId, cardId } = yield* seedCard(dir);
      const now = new Date().toISOString();
      yield* sqlRun(
        `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at)
         VALUES ('T1', ?, 'impl', 'claude', 'm', 'auto', ?, ?)`,
        [projectId, now, now],
      );
      const worktree = yield* Worktrees.insert({
        id: "wt-1",
        projectId,
        cardId,
        threadId: "T1",
        path: join(dir, "wt"),
        branch: "aftermath/t",
        baseRef: null,
        baseSha: "abc",
        baseDirty: false,
      });
      yield* insertRun("run-review", cardId, "review");
      yield* CardRuns.setState("run-review", "pending", "running", { threadId: "T2" });
      const run = yield* CardRuns.get("run-review");
      return {
        worktree,
        run,
        byT1: yield* Worktrees.byThread("T1"),
        byT2: yield* Worktrees.byThread("T2"),
        byT3: yield* Worktrees.byThread("T3"),
      };
    }),
  );
  expect(Option.getOrThrow(out.run).threadId).toBe("T2");
  expect(Option.getOrThrow(out.byT1).id).toBe(out.worktree.id);
  expect(Option.getOrThrow(out.byT2).id).toBe(out.worktree.id);
  expect(Option.isNone(out.byT3)).toBe(true);
});

test("review report round-trip", async () => {
  const dir = freshDir();
  const report = {
    verdict: "changes",
    summary: "s",
    findings: [{ severity: "major", text: "t", file: "a.ts", line: 3 }],
  } as const;
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      const none = yield* CardRuns.latestReview(cardId);
      yield* insertRun("run-first", cardId, "first");
      yield* insertRun("run-review", cardId, "review");
      const unreported = yield* CardRuns.latestReview(cardId);
      yield* CardRuns.setReviewReport("run-review", report);
      const reported = yield* CardRuns.latestReview(cardId);
      // A report this build cannot decode reads as none; the run is still the latest review.
      yield* sqlRun(`UPDATE card_runs SET review_report = '{"verdict":"maybe"}' WHERE id = 'run-review'`);
      const garbled = yield* CardRuns.latestReview(cardId);
      return { none, unreported, reported, garbled };
    }),
  );
  expect(Option.isNone(out.none)).toBe(true);
  expect(Option.getOrThrow(out.unreported).run.id).toBe("run-review");
  expect(Option.isNone(Option.getOrThrow(out.unreported).report)).toBe(true);
  const latest = Option.getOrThrow(out.reported);
  expect(latest.run.id).toBe("run-review");
  expect(Option.getOrThrow(latest.report)).toEqual(report);
  expect(Option.getOrThrow(out.garbled).run.id).toBe("run-review");
  expect(Option.isNone(Option.getOrThrow(out.garbled).report)).toBe(true);
});

test("latestStarted skips review runs", async () => {
  const dir = freshDir();
  const latest = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      const at = new Date().toISOString();
      yield* insertRun("run-first", cardId, "first");
      yield* CardRuns.setState("run-first", "pending", "running", { startedAt: at });
      yield* insertRun("run-review", cardId, "review");
      yield* CardRuns.setState("run-review", "pending", "running", { startedAt: at, threadId: "T2" });
      return yield* CardRuns.latestStarted(cardId);
    }),
  );
  expect(Option.getOrThrow(latest).seq).toBe(1);
  expect(Option.getOrThrow(latest).kind).toBe("first");
});

test("reviewThreadIds: review runs bound to their own thread, never the card's thread", async () => {
  const dir = freshDir();
  const ids = await boot(
    dir,
    Effect.gen(function* () {
      const { projectId, cardId } = yield* seedCard(dir);
      const base = { projectId, agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" } as const;
      yield* Threads.insert({ ...base, id: "T-impl", title: "impl" });
      yield* Cards.setThread(cardId, "T-impl");
      yield* insertRun("run-first", cardId, "first");
      yield* CardRuns.setState("run-first", "pending", "running", { threadId: "T-impl" });
      // A review that started (bound to its own thread), then ended.
      yield* insertRun("run-review", cardId, "review");
      yield* CardRuns.setState("run-review", "pending", "completed", { threadId: "T-review" });
      // A review cancelled before its thread was made: its row still names the card's thread.
      yield* insertRun("run-review-2", cardId, "review");
      yield* CardRuns.setState("run-review-2", "pending", "cancelled", { threadId: "T-impl" });
      return yield* CardRuns.reviewThreadIds();
    }),
  );
  expect(ids).toEqual(["T-review"]);
});

const COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM cards) AS cards,
  (SELECT COUNT(*) FROM card_runs) AS runs,
  (SELECT COUNT(*) FROM card_attachments) AS attachments,
  (SELECT COUNT(*) FROM card_activity) AS activity,
  (SELECT COUNT(*) FROM worktrees WHERE card_id = 'card-old') AS worktreeCards,
  (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'cards_search_%') AS triggers,
  (SELECT COUNT(*) FROM effect_sql_migrations WHERE migration_id = 23) AS ledger`;

const counts = sqlRun(COUNTS_SQL).pipe(Effect.map((rows) => rows[0] as Record<string, number>));

/** Seeds a 0023-shaped database with raw SQL (the accessors already read 0024's columns). */
const seedOld = (dataDir: string) =>
  Effect.gen(function* () {
    const now = new Date().toISOString();
    yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES ('p-old', 'p', ?, ?)`, [
      join(dataDir, "proj"),
      now,
    ]);
    yield* sqlRun(
      `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode,
         attention, created_by_agent, created_at, updated_at)
       VALUES ('card-old', 'p-old', 'review', 'a0', 'old', 'd', 'claude', 'm', 'auto', 'tests-failed', 'claude', ?, ?)`,
      [now, now],
    );
    yield* sqlRun(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev,
         requested_at, started_at, ended_at, depth)
       VALUES ('run-old', 'card-old', 1, 'first', 'completed', 'old', 'd', 0, ?, ?, ?, 1)`,
      [now, now, now],
    );
    yield* sqlRun(
      `INSERT INTO attachments (id, name, mime, kind, size, file_name, created_at)
       VALUES ('att-old', 'a.png', 'image/png', 'image', 1, 'a.png', ?)`,
      [now],
    );
    yield* sqlRun(`INSERT INTO card_attachments (card_id, attachment_id, position) VALUES ('card-old', 'att-old', 0)`);
    yield* sqlRun(`INSERT INTO card_activity (id, card_id, at, text) VALUES ('act-old', 'card-old', ?, 'Moved')`, [now]);
    yield* sqlRun(
      `INSERT INTO worktrees (id, project_id, card_id, path, branch, base_sha, base_dirty, state, created_at)
       VALUES ('wt-old', 'p-old', 'card-old', ?, 'aftermath/old', 'abc', 0, 'active', ?)`,
      [join(dataDir, "wt"), now],
    );
  });

test("0024 keeps rows from 0023", async () => {
  const dir = freshDir();
  await bootBefore0024(dir, seedOld(dir));
  const out = await boot(
    dir,
    Effect.gen(function* () {
      return {
        counts: yield* counts,
        card: yield* Cards.get("card-old"),
        run: yield* CardRuns.get("run-old"),
        violations: yield* sqlRun("PRAGMA foreign_key_check"),
      };
    }),
  );
  expect(out.counts).toEqual({
    cards: 1,
    runs: 1,
    attachments: 1,
    activity: 1,
    worktreeCards: 1,
    triggers: 3,
    ledger: 1,
  });
  const card = Option.getOrThrow(out.card);
  expect(card.attention).toBe("tests-failed");
  expect(card.createdByAgent).toBe("claude");
  expect(card.autoRounds).toBe(0);
  const run = Option.getOrThrow(out.run);
  expect(run.depth).toBe(1);
  expect(run.threadId).toBeNull();
  expect(out.violations).toEqual([]);
});

// C0 §4: the approval is saved on the review run's row, not only in memory. How it could fail:
// the app restarts between the approve and the suite's end, and the approval is gone.
test("0026 adds card_runs.approval, nullable", async () => {
  const dir = freshDir();
  const columns = await boot(
    dir,
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql<{ readonly name: string; readonly notnull: number }>`SELECT name, "notnull" FROM pragma_table_info('card_runs')`,
    ).pipe(Effect.orDie),
  );
  expect(columns.find((c) => c.name === "approval")).toEqual({ name: "approval", notnull: 0 });
  expect(Object.keys(migrations)).toContain("0026_card_run_approval");
});

test("a saved approval survives reopening the database", async () => {
  const dir = freshDir();
  const approval = {
    head: "a".repeat(40),
    treeSha256: "b".repeat(64),
    files: [
      { path: "src/a.ts", sha256: "c".repeat(64), untracked: false },
      { path: "old.ts", sha256: null, untracked: false },
      { path: "notes.txt", sha256: "d".repeat(64), untracked: true },
    ],
  };
  const before = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      const none = yield* CardRuns.approvalFor(cardId);
      yield* insertRun("run-first", cardId, "first");
      yield* insertRun("run-review", cardId, "review");
      const unsaved = yield* CardRuns.approvalFor(cardId);
      yield* CardRuns.setApproval("run-review", approval);
      return { cardId, none, unsaved };
    }),
  );
  expect(before.none).toBeNull();
  expect(before.unsaved).toBeNull();
  // A fresh process: a new connection on the same file.
  const after = await boot(
    dir,
    Effect.gen(function* () {
      const saved = yield* CardRuns.approvalFor(before.cardId);
      // A newer review that did not approve: the card has no approval any more.
      yield* insertRun("run-review-2", before.cardId, "review");
      const superseded = yield* CardRuns.approvalFor(before.cardId);
      // Cleared on its own row.
      yield* CardRuns.setApproval("run-review", null);
      yield* CardRuns.setApproval("run-review-2", approval);
      const second = yield* CardRuns.approvalFor(before.cardId);
      // A row this build cannot decode reads as none.
      yield* sqlRun(`UPDATE card_runs SET approval = '{"head":1}' WHERE id = 'run-review-2'`);
      const garbled = yield* CardRuns.approvalFor(before.cardId);
      return { saved, superseded, second, garbled };
    }),
  );
  expect(after.saved).toEqual(approval);
  expect(after.superseded).toBeNull();
  expect(after.second).toEqual(approval);
  expect(after.garbled).toBeNull();
});

test("0024 is idempotent", async () => {
  const dir = freshDir();
  await bootBefore0024(dir, seedOld(dir));
  const first = await boot(
    dir,
    Effect.gen(function* () {
      yield* Cards.setAutoRounds("card-old", 2);
      return yield* counts;
    }),
  );
  await boot(dir, sqlRun("DELETE FROM effect_sql_migrations WHERE migration_id = 24"));
  const out = await boot(
    dir,
    Effect.gen(function* () {
      return { counts: yield* counts, card: yield* Cards.get("card-old") };
    }),
  );
  expect(out.counts).toEqual(first);
  expect(Option.getOrThrow(out.card).autoRounds).toBe(2);
});

// C0 §3: the diff gates' attention flags are stored. How it could fail: the CHECK still refuses
// them, so a gate's stop cannot be written and the card moves on as if nothing was found.
test("0028 accepts rule-file and secret-found", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      yield* Cards.setAttention(cardId, "rule-file", "CLAUDE.md");
      const first = yield* Cards.get(cardId);
      yield* Cards.setAttention(cardId, "secret-found", "a.ts:2");
      const second = yield* Cards.get(cardId);
      return { first, second };
    }),
  );
  expect(Option.getOrThrow(out.first).attention).toBe("rule-file");
  expect(Option.getOrThrow(out.second).attention).toBe("secret-found");
  expect(Object.keys(migrations)).toContain("0028_card_attention_gates");
});

test("0028 keeps every card row, its children and its dependencies", async () => {
  const dir = freshDir();
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0028"));
  const pragmas = Layer.effectDiscard(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA foreign_keys = ON`));
  const connected = Layer.provideMerge(pragmas, SqliteClient.layer({ filename: join(dir, DB_FILE) }));
  const layer = Layer.provideMerge(SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }), connected);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* seedOld(dir);
      yield* sqlRun(`UPDATE cards SET depends_on = '["x"]', auto_rounds = 2 WHERE id = 'card-old'`);
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
  const out = await boot(
    dir,
    Effect.gen(function* () {
      return {
        counts: yield* counts,
        card: yield* Cards.get("card-old"),
        dependsOn: yield* sqlRun(`SELECT depends_on AS d FROM cards WHERE id = 'card-old'`),
        violations: yield* sqlRun("PRAGMA foreign_key_check"),
      };
    }),
  );
  expect(out.counts).toMatchObject({ cards: 1, runs: 1, attachments: 1, activity: 1, worktreeCards: 1, triggers: 3 });
  const card = Option.getOrThrow(out.card);
  expect(card.attention).toBe("tests-failed");
  expect(card.autoRounds).toBe(2);
  expect(out.dependsOn).toEqual([{ d: '["x"]' }]);
  expect(out.violations).toEqual([]);
});

// C0-5 review, finding 1: the owner's go-ahead on rule files outlives the process. How it could
// fail: an app restart between the owner's move and the suite's end loses it, and the card stops.
test("0028 stores the rule files the owner let through", async () => {
  const dir = freshDir();
  const files = [
    { path: "CLAUDE.md", sha256: "a".repeat(64) },
    { path: "AGENTS.md", sha256: null },
  ];
  const cardId = await boot(
    dir,
    Effect.gen(function* () {
      const { cardId } = yield* seedCard(dir);
      expect(yield* Cards.ruleFilesAccepted(cardId)).toEqual([]);
      yield* Cards.setRuleFilesAccepted(cardId, files);
      return cardId;
    }),
  );
  const after = await boot(
    dir,
    Effect.gen(function* () {
      const saved = yield* Cards.ruleFilesAccepted(cardId);
      yield* sqlRun(`UPDATE cards SET rule_files_accepted = '[{"path":1}]' WHERE id = ?`, [cardId]);
      return { saved, garbled: yield* Cards.ruleFilesAccepted(cardId) };
    }),
  );
  expect(after.saved).toEqual(files);
  // A row this build cannot read accepts nothing (fail closed).
  expect(after.garbled).toEqual([]);
});
