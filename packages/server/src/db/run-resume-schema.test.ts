import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "./card-runs.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** C1 unattended (Task 5): migration 0032, who started a run, and the restart-resume stamp. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "run-resume-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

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

test("0032 runs right after 0031 (no gap)", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0031_card_progress") + 1]).toBe("0032_run_resume");
});

test("boot interrupts live runs and returns their ids; the restart fields read back", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      yield* CardRuns.insert({ ...baseRun("old", cardId), state: "completed" });
      yield* CardRuns.insert({
        ...baseRun("live", cardId),
        kind: "continue",
        retryCount: 2,
        depth: 1,
        caller: "remote-non-owner",
        starterAccountId: "acc-remote",
        resumedAt: 1_765_000_000_000,
      });
      const ids = yield* CardRuns.interruptAllLive("2026-12-06T00:00:00.000Z");
      const live = yield* CardRuns.restarted("live");
      const card = yield* Cards.get(cardId);
      return { ids, live, card };
    }),
  );
  expect(out.ids).toEqual(["live"]);
  expect(Option.getOrThrow(out.live)).toEqual({
    id: "live",
    cardId: "card-1",
    kind: "continue",
    state: "interrupted",
    error: "app-restart",
    depth: 1,
    retryCount: 2,
    rateLimitStreak: 0,
    notBefore: null,
    caller: "remote-non-owner",
    starterAccountId: "acc-remote",
    resumedAt: 1_765_000_000_000,
  });
  expect(Option.getOrThrow(out.card).attention).toBe("interrupted");
});

test("a run inserted without a caller reads back null (never resumed)", async () => {
  const dir = freshDir();
  const row = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      yield* CardRuns.insert(baseRun("r1", cardId));
      return yield* CardRuns.restarted("r1");
    }),
  );
  const r = Option.getOrThrow(row);
  expect(r.caller).toBeNull();
  expect(r.starterAccountId).toBeNull();
  expect(r.resumedAt).toBeNull();
});
