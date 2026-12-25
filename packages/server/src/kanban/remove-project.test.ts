import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThreadBusy } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { removeProject } from "./remove-project.js";

/** `RemoveProject` against a real database; the thread and card deletes are the services' (stubbed to their rows). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scene = (over: { readonly busy?: string; readonly refusesMove?: boolean; readonly keepThreads: boolean }) => {
  const dir = mkdtempSync(join(tmpdir(), "remove-project-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const context = yield* Effect.context<SqlClient.SqlClient>();
      const p = yield* Projects.insertOrGet({ name: "p", path: join(dir, "p") });
      const other = yield* Projects.insertOrGet({ name: "q", path: join(dir, "q") });
      const general = yield* Projects.ensureGeneral(join(dir, "general"));
      const make = (id: string, projectId: string) =>
        Threads.insert({ id, projectId, title: id, agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
      for (const id of ["plain", "parent", "child"]) yield* make(id, p.id);
      yield* make("elsewhere", other.id);
      yield* sql`UPDATE threads SET parent_thread_id = 'parent' WHERE id = 'child'`;
      const deleted: string[] = [];
      const exit = yield* Effect.exit(
        removeProject({
          projectId: p.id,
          keepThreads: over.keepThreads,
          engine: { liveRunOf: () => undefined },
          board: { remove: () => Effect.void },
          chat: {
            isIdle: (id) => id !== over.busy,
            deleteThread: (id) => Effect.suspend(() => (deleted.push(id), Threads.remove(id).pipe(Effect.provideContext(context), Effect.asVoid))),
            moveToProject: (id) =>
              over.refusesMove === true
                ? Effect.fail(new ThreadBusy({ threadId: id }))
                : Threads.setProject(id, general.id).pipe(Effect.andThen(Threads.get(id)), Effect.map((t) => Option.getOrThrow(t) as never), Effect.provideContext(context)),
          },
        }),
      );
      const rows = yield* Threads.listAll();
      return {
        exit,
        deleted,
        project: Option.isSome(yield* Projects.get(p.id)),
        threads: Object.fromEntries(rows.map((t) => [t.id, t.projectId === general.id ? "daily" : t.projectId === p.id ? "p" : "q"])),
      };
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

test("deletes the project with its threads, the ones under others first, and no other project's", async () => {
  const r = await scene({ keepThreads: false });
  expect(r.exit).toMatchObject({ _tag: "Success", value: { threadsKept: 0 } });
  expect(r.deleted[0]).toBe("child");
  expect(r.project).toBe(false);
  expect(r.threads).toEqual({ elsewhere: "q" });
});

test("keeping the threads moves the plain ones to the daily threads", async () => {
  const r = await scene({ keepThreads: true });
  expect(r.exit).toMatchObject({ _tag: "Success", value: { threadsKept: 1 } });
  expect(r.threads).toEqual({ plain: "daily", elsewhere: "q" });
  expect(r.project).toBe(false);
});

test("anything running, or a thread that cannot be kept after all, removes nothing", async () => {
  for (const over of [{ keepThreads: false, busy: "child" }, { keepThreads: true, refusesMove: true }]) {
    const r = await scene(over);
    expect(r.exit._tag).toBe("Failure");
    expect(JSON.stringify(r.exit)).toContain("busy");
    expect(r.deleted).toEqual([]);
    expect(r.project).toBe(true);
    expect(Object.keys(r.threads).sort()).toEqual(["child", "elsewhere", "parent", "plain"]);
  }
});
