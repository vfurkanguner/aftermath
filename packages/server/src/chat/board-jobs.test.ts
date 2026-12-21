import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Jobs from "../db/background-jobs.js";
import { makeBackgroundJobs } from "./background-jobs.js";
import { DIED_REASONS, JOBS_SERVER_NAME, makeBoardJobs, RUN_JOB_TOOL_NAME } from "./board-jobs.js";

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

interface HarnessOptions {
  readonly alive?: (pid: number) => boolean;
  readonly livenessMs?: number;
}

const withJobs = <A>(
  dataDir: string,
  body: (h: ReturnType<typeof harness>) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
  options: HarnessOptions = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      return yield* body(harness(dataDir, db, options));
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie),
  );

const harness = (dataDir: string, db: import("effect").Context.Context<SqlClient.SqlClient>, options: HarnessOptions = {}) => {
  const lines: string[] = [];
  const reported: string[] = [];
  const withDb = Effect.provideContext(db);
  const chatLine = (threadId: string, text: string) => Effect.sync(() => void lines.push(`${threadId}: ${text}`));
  const jobs = makeBackgroundJobs({ withDb, chatLine, notify: () => Effect.void, changed: Effect.void, log: () => Effect.void });
  const board = makeBoardJobs({
    dataDir,
    jobs,
    withDb,
    chatLine,
    log: () => Effect.void,
    ended: (threadId, text) => Effect.sync(() => void reported.push(`${threadId}: ${text}`)),
    ...options,
  });
  return { lines, reported, jobs, board };
};

test("a board_run_job job survives its session ending and posts its result to its thread", async () => {
  const dir = freshDir();
  await withJobs(dir, ({ lines, reported, jobs, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const server = board.toolServer({ threadId: "t1", cwd: dir, sandbox: undefined, env: { PATH: process.env.PATH } });
      expect(server.name).toBe(JOBS_SERVER_NAME);
      const tool = server.tools.find((t) => t.name === RUN_JOB_TOOL_NAME);
      const started = yield* tool!.call({ command: "sleep 0.4; echo compiled 42 files; echo built" });
      expect(started.isError).toBe(false);
      expect(started.text).toMatch(/^Started job /);
      // The log is under the chat's folder, where its (sandboxed) agent may read it.
      expect(started.text).toContain(join(dir, ".aftermath", "jobs"));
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
      // The server is told it ended (a short report turn, when the chat is idle).
      expect(reported).toEqual([lines[0]]);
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
  await withJobs(dir, ({ lines, reported, jobs, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      // The shell starts a grandchild: it must go too.
      const job = yield* board.start({
        threadId: "t2",
        command: "sleep 60 & echo $! > grandchild.pid; wait",
        cwd: dir,
        env: { PATH: process.env.PATH },
        logDir: join(dir, "logs"),
      });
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
      // A stop is the owner's: no report turn for it.
      expect(reported).toEqual([]);
    }),
  );
});

test("a board job runs with the env it is given, never the server's own", async () => {
  const dir = freshDir();
  process.env.AFT571_SERVER_SECRET = "server-only-value";
  try {
    await withJobs(dir, ({ lines, board }) =>
      Effect.gen(function* () {
        yield* board.open;
        yield* board.start({
          threadId: "t3",
          command: 'echo "secret=[$AFT571_SERVER_SECRET] project=[$PROJECT_VAR]"',
          cwd: dir,
          env: { PATH: process.env.PATH, PROJECT_VAR: "from-project" },
          logDir: join(dir, "logs"),
        });
        yield* Effect.promise(() => until(() => lines.length > 0));
        expect(lines[0]).toContain("secret=[] project=[from-project]");
        expect(lines[0]).not.toContain("server-only-value");
      }),
    );
  } finally {
    delete process.env.AFT571_SERVER_SECRET;
  }
});

test("closing a chat stops its board jobs' process groups silently", async () => {
  const dir = freshDir();
  await withJobs(dir, ({ lines, reported, jobs, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const job = yield* board.start({ threadId: "t4", command: "sleep 60", cwd: dir, env: { PATH: process.env.PATH }, logDir: join(dir, "logs") });
      const pid = (yield* Jobs.get(job.id))!.pid!;
      expect(alive(pid)).toBe(true);
      expect(yield* board.stopThread("t4")).toBe(1);
      yield* Effect.promise(() => until(() => !alive(pid)));
      yield* Effect.promise(() => until(() => jobs.running("t4").length === 0));
      expect((yield* Jobs.get(job.id))?.state).toBe("stopped");
      // The chat is gone: nothing is posted to it, and no report turn.
      expect(lines).toEqual([]);
      expect(reported).toEqual([]);
    }),
  );
});

/*
 * AFT-602: a job that ends with no exit (killed, its process vanished, the app quit or restarted
 * under it) is marked died with the reason, posted to its chat and told (never a silent empty log).
 */

test("a board job killed from outside is marked died, with the signal, and its empty log is said", async () => {
  const dir = freshDir();
  await withJobs(dir, ({ lines, reported, jobs, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const job = yield* board.start({ threadId: "t5", command: "sleep 60", cwd: dir, env: { PATH: process.env.PATH }, logDir: join(dir, "logs") });
      const pid = (yield* Jobs.get(job.id))!.pid!;
      process.kill(-pid, "SIGKILL");
      yield* Effect.promise(() => until(() => lines.length > 0));
      const row = yield* Jobs.get(job.id);
      expect(row?.state).toBe("died");
      expect(row?.reason).toContain("SIGKILL");
      expect(lines[0]).toMatch(/^t5: Background job 'sleep 60' died after \d+s: it was killed \(SIGKILL/);
      expect(lines[0]).toContain("Its log is empty.");
      expect(reported).toEqual([lines[0]]);
      expect(yield* jobs.turnNote("t5")).toContain("died: it was killed (SIGKILL");
    }),
  );
});

test("a board job whose process vanished with no exit seen is marked died once", async () => {
  const dir = freshDir();
  const gone = new Set<number>();
  await withJobs(
    dir,
    ({ lines, reported, board }) =>
      Effect.gen(function* () {
        yield* board.open;
        const job = yield* board.start({ threadId: "t6", command: "sleep 60", cwd: dir, env: { PATH: process.env.PATH }, logDir: join(dir, "logs") });
        const pid = (yield* Jobs.get(job.id))!.pid!;
        expect((yield* Jobs.get(job.id))?.state).toBe("running");
        gone.add(pid);
        yield* Effect.promise(() => until(() => lines.length > 0));
        const row = yield* Jobs.get(job.id);
        expect(row?.state).toBe("died");
        expect(row?.reason).toBe(DIED_REASONS.vanished);
        expect(lines[0]).toContain(`died after`);
        expect(lines[0]).toContain(DIED_REASONS.vanished);
        // Its real exit, seen late, tells nothing more.
        process.kill(-pid, "SIGKILL");
        yield* Effect.promise(() => until(() => !alive(pid)));
        yield* Effect.sleep("200 millis");
        expect(lines).toHaveLength(1);
        expect(reported).toHaveLength(1);
      }),
    { alive: (pid) => !gone.has(pid) && alive(pid), livenessMs: 50 },
  );
});

test("a board job the app's quit ended is told as died at the next boot, and its chat is woken", async () => {
  const dir = freshDir();
  let pid = 0;
  let id = "";
  await withJobs(dir, ({ lines, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const job = yield* board.start({ threadId: "t7", command: "sleep 60", cwd: dir, env: { PATH: process.env.PATH }, logDir: join(dir, "logs") });
      id = job.id;
      pid = (yield* Jobs.get(job.id))!.pid!;
      board.closeAll();
      yield* Effect.promise(() => until(() => !alive(pid)));
      yield* Effect.sleep("100 millis");
      // Quitting writes nothing: the row stays running for the next boot.
      expect((yield* Jobs.get(job.id))?.state).toBe("running");
      expect(lines).toEqual([]);
    }),
  );
  await withJobs(dir, ({ lines, reported, board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const row = yield* Jobs.get(id);
      expect(row?.state).toBe("died");
      expect(row?.reason).toBe(DIED_REASONS.appQuit);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^t7: Background job 'sleep 60' died: the app quit or restarted while it ran/);
      expect(lines[0]).toContain("Its log is empty.");
      expect(reported).toEqual([lines[0]]);
      // Told once: another boot says nothing more.
      yield* board.open;
      expect(lines).toHaveLength(1);
    }),
  );
});

test("at boot, a job gone without the app's quit, or still running, is told as died with its reason", async () => {
  const dir = freshDir();
  await withJobs(
    dir,
    ({ lines, reported, board }) =>
      Effect.gen(function* () {
        const at = new Date().toISOString();
        yield* Jobs.insert({ id: "gone", threadId: "t8", kind: "board", toolCallId: null, command: "pnpm typecheck", outputFile: join(dir, "none.log"), pid: 999_001, startedAt: at });
        yield* Jobs.insert({ id: "still", threadId: "t9", kind: "board", toolCallId: null, command: "pnpm test", outputFile: null, pid: 999_002, startedAt: at });
        yield* board.open;
        expect((yield* Jobs.get("gone"))?.reason).toBe(DIED_REASONS.vanishedWhileAway);
        expect((yield* Jobs.get("still"))?.reason).toBe(DIED_REASONS.sweptAtBoot);
        expect((yield* Jobs.get("gone"))?.state).toBe("died");
        expect(lines.find((l) => l.startsWith("t8: "))).toContain("Its log is empty.");
        expect(lines.find((l) => l.startsWith("t9: "))).toContain("died: it was still running when the app started again");
        expect(reported).toHaveLength(2);
      }),
    { alive: (pid) => pid === 999_002 },
  );
});

test("AFT-573: a symlinked .aftermath/jobs escaping the turn folder is refused (no log created outside)", async () => {
  const dir = freshDir();
  const outside = freshDir();
  mkdirSync(join(dir, ".aftermath"), { recursive: true });
  symlinkSync(outside, join(dir, ".aftermath", "jobs"));
  await withJobs(dir, ({ board }) =>
    Effect.gen(function* () {
      yield* board.open;
      const server = board.toolServer({ threadId: "t-escape", cwd: dir, sandbox: undefined, env: { PATH: process.env.PATH } });
      const tool = server.tools.find((t) => t.name === RUN_JOB_TOOL_NAME)!;
      const out = yield* tool.call({ command: "echo hi" });
      expect(out.isError).toBe(true);
      expect(readdirSync(outside)).toEqual([]);
    }),
  );
});
