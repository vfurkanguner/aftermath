import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";

/** Card dependencies (migration 0027): stored, read back, and dropped when a dependency is deleted. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-deps-"));
  dirs.push(dir);
  return dir;
};

const run = <A>(
  dataDir: string,
  body: Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const card = (projectId: string, id: string, rank: string) =>
  Cards.insert({
    id,
    projectId,
    column: "todo",
    rank,
    title: id,
    description: "",
    agent: "claude",
    model: "m",
    permissionMode: "ask",
    accountId: "claude-default",
  });

test("a new card depends on nothing; setDependsOn stores the list in order", async () => {
  const dir = freshDir();
  const result = await run(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const a = yield* card(project.id, "a", "a0");
      yield* card(project.id, "b", "a1");
      yield* card(project.id, "c", "a2");
      yield* Cards.setDependsOn("c", ["b", "a"]);
      const c = Option.getOrThrow(yield* Cards.get("c"));
      yield* Cards.setDependsOn("c", []);
      const cleared = Option.getOrThrow(yield* Cards.get("c"));
      return { fresh: a.dependsOn, set: c.dependsOn, cleared: cleared.dependsOn };
    }),
  );
  expect(result).toEqual({ fresh: [], set: ["b", "a"], cleared: [] });
});

test("deleting a card drops it from every card that depended on it", async () => {
  const dir = freshDir();
  const result = await run(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* card(project.id, "a", "a0");
      yield* card(project.id, "b", "a1");
      yield* card(project.id, "c", "a2");
      yield* card(project.id, "d", "a3");
      yield* Cards.setDependsOn("c", ["a", "b"]);
      yield* Cards.setDependsOn("d", ["a"]);
      yield* Cards.remove("a");
      const rows = yield* Cards.listByProject(project.id);
      return Object.fromEntries(rows.map((r) => [r.id, r.dependsOn]));
    }),
  );
  expect(result).toEqual({ b: [], c: ["b"], d: [] });
});
