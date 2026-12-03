import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as AllowedPaths from "./allowed-paths.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";

/** Auto-mode approvals (Task 4): the per-project remembered folders (`project_allowed_paths`). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = <A>(body: (projectId: string) => Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> => {
  const dataDir = mkdtempSync(join(tmpdir(), "allowed-paths-"));
  dirs.push(dataDir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
      return yield* body(project.id);
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie),
  );
};

test("add is idempotent and list returns it", async () => {
  const rows = await run((id) =>
    Effect.gen(function* () {
      yield* AllowedPaths.add(id, "/work/repo");
      yield* AllowedPaths.add(id, "/work/repo");
      return yield* AllowedPaths.list(id);
    }),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.path).toBe("/work/repo");
  expect(typeof rows[0]?.createdAt).toBe("string");
  expect(Number.isNaN(Date.parse(rows[0]?.createdAt ?? ""))).toBe(false);
});

test("remove drops only that path", async () => {
  const rows = await run((id) =>
    Effect.gen(function* () {
      yield* AllowedPaths.add(id, "/work/a");
      yield* AllowedPaths.add(id, "/work/b");
      yield* AllowedPaths.remove(id, "/work/a");
      return yield* AllowedPaths.list(id);
    }),
  );
  expect(rows.map((r) => r.path)).toEqual(["/work/b"]);
});

test("deleting the project cascades", async () => {
  const rows = await run((id) =>
    Effect.gen(function* () {
      yield* AllowedPaths.add(id, "/work/a");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM projects WHERE id = ${id}`.pipe(Effect.orDie);
      return yield* AllowedPaths.list(id);
    }),
  );
  expect(rows).toEqual([]);
});
