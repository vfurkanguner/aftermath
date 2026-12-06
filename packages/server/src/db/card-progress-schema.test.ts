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

/** C1 unattended (Task 7): migration 0031, the card's progress note and the previous run. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-progress-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0031 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0031"));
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

/** A run in `state`, started at `startedAt` (null: never started). */
const addRun = (id: string, cardId: string, state: "failed" | "completed" | "queued", startedAt: string | null) =>
  Effect.gen(function* () {
    yield* CardRuns.insert({
      id,
      cardId,
      kind: "first",
      state,
      fromColumn: null,
      fromRank: null,
      titleSnapshot: "t",
      descriptionSnapshot: "",
      contentRev: 0,
    });
    if (startedAt !== null) yield* CardRuns.setState(id, state, state, { startedAt });
  });

test("0031 is the next migration after 0030", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0030_run_retry") + 1]).toBe("0031_card_progress");
});

test("a new card has no note; set, read back and cleared with an empty text", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      const before = yield* Cards.progress(cardId);
      const updatedBefore = Option.getOrThrow(yield* Cards.get(cardId)).updatedAt;
      yield* Effect.sleep("5 millis");
      yield* Cards.setProgress(cardId, "Decided: X.\nNext: Y.");
      const after = yield* Cards.progress(cardId);
      const updatedAfter = Option.getOrThrow(yield* Cards.get(cardId)).updatedAt;
      yield* Cards.setProgress(cardId, "");
      const cleared = yield* Cards.progress(cardId);
      const missing = yield* Cards.progress("no-such-card");
      return { before, after, cleared, missing, moved: updatedAfter > updatedBefore };
    }),
  );
  expect(out.before).toBeNull();
  expect(out.after).toBe("Decided: X.\nNext: Y.");
  expect(out.moved).toBe(true);
  expect(out.cleared).toBeNull();
  expect(out.missing).toBeNull();
});

test("0031 adds the column to a database 0030 left, keeping its cards (NULL)", async () => {
  const dir = freshDir();
  // Raw SQL: `Cards.insert` reads back columns later migrations add.
  await bootBefore0031(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
        VALUES ('card-1', ${project.id}, 'in_progress', 'a0', 't', '', 'claude', 'm', 'auto', 'claude-default', ${now}, ${now})`;
    }),
  );
  const note = await boot(dir, Cards.progress("card-1"));
  expect(note).toBeNull();
  const card = await boot(dir, Cards.get("card-1"));
  expect(Option.isSome(card)).toBe(true);
});

test("the previous run is the newest ended run that started, other than the one starting", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      const none = yield* CardRuns.previousStarted(cardId, "r9");
      yield* addRun("r1", cardId, "completed", "2026-12-05T10:00:00.000Z");
      yield* addRun("r2", cardId, "failed", "2026-12-05T11:00:00.000Z");
      yield* CardRuns.setState("r2", "failed", "failed", { error: "API Error: 503", failureClass: "transient" });
      // Never started (an undone run): skipped.
      yield* addRun("r3", cardId, "completed", null);
      // The run about to start (even once it has a start time): skipped.
      yield* addRun("r4", cardId, "queued", "2026-12-05T12:00:00.000Z");
      const previous = yield* CardRuns.previousStarted(cardId, "r4");
      return { none, previous };
    }),
  );
  expect(Option.isNone(out.none)).toBe(true);
  const previous = Option.getOrThrow(out.previous);
  expect(previous.id).toBe("r2");
  expect(previous.failureClass).toBe("transient");
  expect(previous.error).toBe("API Error: 503");
});
