import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { MAIN_RED_PREFIX, type MainRedInput, mainRedWrite } from "./main-red.js";

/*
 * Review of 2026-12-10: the nightly's "main is red" card is found by who made it (a scheduled run,
 * with the nightly's opening line), never by its title: a renamed one is still updated, and an
 * owner's card whose title happens to start with "main is red: " is left alone.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(body: (projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "main-red-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const projectId = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") })).id;
      return yield* body(projectId);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const night = (projectId: string, runId: string, spec: string): MainRedInput => ({
  projectId,
  sha: "a".repeat(40),
  branch: "main",
  lastGreen: null,
  merges: [],
  failures: [{ name: `${spec} › fails`, message: "boom" }],
  failuresOmitted: 0,
  reportPath: null,
  at: "2026-12-10T03:00:00Z",
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "claude-default",
  createdByTask: { label: "scheduled task “Nightly”", runId },
});

test("a renamed red card is still the one updated; an owner's card titled like one is never touched", async () => {
  await boot((projectId) =>
    Effect.gen(function* () {
      // The owner's own card, in To do, whose title starts with the prefix.
      const own = yield* Cards.insert({
        id: "owner-card",
        projectId,
        column: "todo",
        rank: "a0",
        title: `${MAIN_RED_PREFIX}my notes`,
        description: "mine",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      const first = yield* mainRedWrite(night(projectId, "run-1", "e2e/a.spec.ts"));
      expect(first).toMatchObject({ opened: true });
      expect(first!.id).not.toBe(own.id);
      // The owner renames the nightly's card.
      yield* Cards.update(first!.id, { title: "Fix badges on main" });
      const second = yield* mainRedWrite(night(projectId, "run-2", "e2e/b.spec.ts"));
      expect(second).toEqual({ id: first!.id, opened: false });
      const mine = Option.getOrThrow(yield* Cards.get(own.id));
      expect(mine).toMatchObject({ title: `${MAIN_RED_PREFIX}my notes`, description: "mine", attention: null });
      expect((yield* Cards.listByProject(projectId)).length).toBe(2);
    }),
  );
});
