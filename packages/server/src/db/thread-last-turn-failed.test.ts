import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/** A thread's `lastTurnFailed`: its latest finished turn is a `turn-failed` (the sidebar's ⊗). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

test("lastTurnFailed follows the latest finished turn only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "thread-last-failed-"));
  dirs.push(dir);
  const seen = await run(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* Threads.insert({ id: "t", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
      let seq = 0;
      const add = (turn: string, type: string) => {
        seq += 1;
        return sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at)
          VALUES ('t', ${seq}, ${turn}, ${type}, '{}', '2026-12-15T00:00:00Z')`;
      };
      const flag = () => Effect.map(Threads.get("t"), (row) => Option.getOrThrow(row).lastTurnFailed);
      const fresh = yield* flag();
      yield* add("1", "turn-started");
      yield* add("1", "turn-failed");
      const failed = yield* flag();
      // A new turn that has not finished yet: the failed one is still the latest finished.
      yield* add("2", "turn-started");
      yield* add("2", "text");
      const running = yield* flag();
      yield* add("2", "turn-completed");
      const recovered = yield* flag();
      const listed = (yield* Threads.listByProject(project.id))[0]?.lastTurnFailed;
      return { fresh, failed, running, recovered, listed };
    }),
  );
  expect(seen).toEqual({ fresh: undefined, failed: true, running: true, recovered: undefined, listed: undefined });
});
