import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Jobs from "../db/background-jobs.js";
import { makeBackgroundJobs } from "./background-jobs.js";
import { JOBS_SERVER_NAME, makeBoardJobs, RUN_JOB_TOOL_NAME } from "./board-jobs.js";

/*
 * AFT-571: `board_run_job`. The server runs the job in its own process group: the agent's session
 * ending does not end it; its result is posted to its thread (and told to the next turn); stopping
 * it from the chat ends its whole process group.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "aft571-jobs-"));
  dirs.push(dir);
  return dir;
};

const until = async (check: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const withJobs = <A>(dataDir: string, body: (h: ReturnType<typeof harness>) => Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      return yield* body(harness(dataDir, db));
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie),
  );

const harness = (dataDir: string, db: import("effect").Context.Context<SqlClient.SqlClient>) => {
  const lines: string[] = [];
  const withDb = Effect.provideContext(db);
  const chatLine = (threadId: string, text: string) => Effect.sync(() => void lines.push(`${threadId}: ${text}`));
  const jobs = makeBackgroundJobs({ withDb, chatLine, notify: () => Effect.void, changed: Effect.void, log: () => Effect.void });
  const board = makeBoardJobs({ dataDir, jobs, withDb, chatLine, log: () => Effect.void });
  return { lines, jobs, board };
};

test("a board_run_job job survives its session ending and posts its result to its thread", async () => {
  const dir = freshDir();
  await withJobs(dir, ({ lines, jobs, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const server = board.toolServer({ threadId: "t1", cwd: dir, sandbox: undefined });
      expect(server.name).toBe(JOBS_SERVER_NAME);
      const tool = server.tools.find((t) => t.name === RUN_JOB_TOOL_NAME);
      const started = yield* tool!.call({ command: "sleep 0.4; echo compiled 42 files; echo built" });
      expect(started.isError).toBe(false);
      expect(started.text).toMatch(/^Started job /);
      expect(jobs.running("t1").map((j) => [j.kind, j.state])).toEqual([["board", "running"]]);

      // The agent's session ends (the card's run, the chat closed): the board job goes on.
      jobs.expectEnd("t1", "card-ended");
      yield* jobs.sessionEnded("t1");
      const id = jobs.running("t1")[0]!.id;
      expect((yield* Jobs.get(id))?.state).toBe("running");
      expect(lines).toEqual([]);

      yield* Effect.promise(() => until(() => lines.length > 0));
      expect(lines[0]).toMatch(/^t1: Background job 'sleep 0\.4; echo compiled 42 files; echo built' finished with exit code 0 after \d+s\./);
      expect(lines[0]).toContain("built");
      const row = yield* Jobs.get(id);
      expect(row?.state).toBe("done");
      expect(row?.exit_code).toBe(0);
      expect(jobs.running("t1")).toEqual([]);
      // The next turn is told, once.
      const note = yield* jobs.turnNote("t1");
      expect(note).toContain("exit code 0");
      expect(note).toContain("built");
      expect(yield* jobs.turnNote("t1")).toBeNull();
    }),
  );
});

test("stopping a board job from the chat ends its whole process group", async () => {
  const dir = freshDir();
  await withJobs(dir, ({ lines, jobs, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      // The shell starts a grandchild: it must go too.
      const job = yield* board.start({ threadId: "t2", command: "sleep 60 & echo $! > grandchild.pid; wait", cwd: dir });
      const row = yield* Jobs.get(job.id);
      const pid = row!.pid!;
      const { readFileSync, existsSync } = yield* Effect.promise(() => import("node:fs"));
      yield* Effect.promise(() => until(() => existsSync(join(dir, "grandchild.pid"))));
      const grandchild = Number(readFileSync(join(dir, "grandchild.pid"), "utf8").trim());
      expect(alive(pid)).toBe(true);
      expect(alive(grandchild)).toBe(true);

      expect(yield* board.stop("other-thread", job.id)).toBe(false);
      expect(yield* board.stop("t2", job.id)).toBe(true);
      yield* Effect.promise(() => until(() => lines.length > 0));
      yield* Effect.promise(() => until(() => !alive(grandchild)));
      expect(alive(pid)).toBe(false);
      expect(lines[0]).toMatch(/^t2: Background job '.*' was stopped after \d+s\./);
      expect((yield* Jobs.get(job.id))?.state).toBe("stopped");
      expect(jobs.running("t2")).toEqual([]);
    }),
  );
});
