import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";
import * as ScmUndo from "./scm-undo.js";

/** Git panel §5: migration 0038 (`scm_undo`) and the Undo stack's reads and writes. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "scm-undo-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

test("0038_scm_undo is the last migration, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys.at(-1)).toBe("0038_scm_undo");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("entries per target, newest first; only open ones are undoable, once", async () => {
  await boot(
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      const a = yield* ScmUndo.add({ projectId: p.id, target: "project", kind: "commit", label: "Commit “a”", data: "{}" }, 1);
      const b = yield* ScmUndo.add({ projectId: p.id, target: "project", kind: "discard", label: "Discard x", data: "{}" }, 2);
      yield* ScmUndo.add({ projectId: p.id, target: "card-1", kind: "commit", label: "Commit “c”", data: "{}" }, 3);
      const list = yield* ScmUndo.list(p.id, "project", 20);
      expect(list.map((r) => r.id)).toEqual([b, a]);
      expect((yield* ScmUndo.newestOpen(p.id, "project"))?.id).toBe(b);
      expect(yield* ScmUndo.markUndone(b, 5)).toBe(true);
      expect(yield* ScmUndo.markUndone(b, 6)).toBe(false);
      expect((yield* ScmUndo.newestOpen(p.id, "project"))?.id).toBe(a);
      expect((yield* ScmUndo.list(p.id, "project", 1))[0]).toMatchObject({ id: b, undoneAt: 5 });
    }),
  );
});
