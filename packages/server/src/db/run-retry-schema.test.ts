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

/** C1 unattended (Task 1): migration 0030 and the run's retry columns. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "run-retry-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0030 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0030"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const seedCard = (dataDir: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const card = yield* Cards.insert({
      id: "card-1",
      projectId: project.id,
      column: "in_progress",
      rank: "a0",
      title: "t",
      description: "",
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
    });
    return card.id;
  });

const baseRun = (id: string, cardId: string) =>
  ({
    id,
    cardId,
    kind: "first",
    state: "running",
    fromColumn: null,
    fromRank: null,
    titleSnapshot: "t",
    descriptionSnapshot: "",
    contentRev: 0,
  }) as const;

test("0030 is the next migration after 0029", () => {
  const keys = Object.keys(migrations);
  expect(keys.indexOf("0030_run_retry")).toBe(keys.indexOf("0029_card_non_owner_author") + 1);
});

test("a fresh run has no class, no retries spent and no wait", async () => {
  const dir = freshDir();
  const run = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      return yield* CardRuns.insert(baseRun("r1", cardId));
    }),
  );
  expect(run.failureClass).toBeNull();
  expect(run.retryCount).toBe(0);
  expect(run.notBefore).toBeNull();
  expect(run.rateLimitStreak).toBe(0);
});

test("0033: insert carries a rate-limit requeue's streak (a restart reads it back)", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      yield* CardRuns.insert({ ...baseRun("r1", cardId), state: "queued", rateLimitStreak: 7, notBefore: 1 });
    }),
  );
  const back = Option.getOrThrow(await boot(dir, CardRuns.get("r1")));
  expect(back.rateLimitStreak).toBe(7);
  expect(back.retryCount).toBe(0);
  // What the restart-resume reads (it carries the streak into the requeued run).
  expect(Option.getOrThrow(await boot(dir, CardRuns.restarted("r1"))).rateLimitStreak).toBe(7);
});

test("setState writes the failure class with `failed`; insert carries a chain's count and wait", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      yield* CardRuns.insert(baseRun("r1", cardId));
      const ok = yield* CardRuns.setState("r1", "running", "failed", {
        error: "API Error: Connection lost while your computer was asleep",
        failureClass: "transient",
        endedAt: "2026-12-05T12:00:00.000Z",
      });
      const failed = yield* CardRuns.get("r1");
      const retry = yield* CardRuns.insert({
        ...baseRun("r2", cardId),
        kind: "continue",
        state: "queued",
        retryCount: 1,
        notBefore: 1_764_936_030_000,
      });
      return { ok, failed, retry };
    }),
  );
  expect(out.ok).toBe(true);
  const failed = Option.getOrThrow(out.failed);
  expect(failed.state).toBe("failed");
  expect(failed.failureClass).toBe("transient");
  expect(out.retry.retryCount).toBe(1);
  expect(out.retry.notBefore).toBe(1_764_936_030_000);
  expect(out.retry.failureClass).toBeNull();
});

test("0030 adds the columns to a database 0029 left, keeping its runs (default 0 / NULL)", async () => {
  const dir = freshDir();
  await bootBefore0030(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model,
          permission_mode, account_id, created_at, updated_at)
        VALUES ('card-1', ${project.id}, 'in_progress', 'a0', 't', '', 'claude', 'm', 'auto', 'claude-default',
          '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`;
      yield* sql`INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot,
          content_rev, requested_at, error)
        VALUES ('old', 'card-1', 1, 'first', 'failed', 't', '', 0, '2026-12-05T00:00:00.000Z', 'boom')`;
    }),
  );
  const old = await boot(dir, CardRuns.get("old"));
  const row = Option.getOrThrow(old);
  expect(row.error).toBe("boom");
  expect(row.failureClass).toBeNull();
  expect(row.retryCount).toBe(0);
  expect(row.notBefore).toBeNull();
  expect(row.rateLimitStreak).toBe(0);
});

test("0033 runs right after 0032 (no gap)", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0032_run_resume") + 1]).toBe("0033_run_rate_limit_streak");
});
