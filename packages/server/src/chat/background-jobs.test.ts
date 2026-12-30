import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, EndedJob } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Jobs from "../db/background-jobs.js";
import { cutLine, makeBackgroundJobs, outputFileOf, progressOf } from "./background-jobs.js";

/*
 * AFT-571: a background job still running when its agent's session ends is marked cut with the
 * reason, written in the chat (and the card's activity), told to the owner once, and told to the
 * thread's next turn (command, how long it ran, its log's tail) once.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "aft571-"));
  dirs.push(dir);
  return dir;
};

const run = <A>(dataDir: string, body: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* body(sql);
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie),
  );

const setup = (clock: { now: number }, extra: Partial<Parameters<typeof makeBackgroundJobs>[0]> = {}) =>
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const lines: string[] = [];
    const notices: string[] = [];
    const ended: EndedJob[] = [];
    const jobs = makeBackgroundJobs({
      withDb: Effect.provideContext(db),
      chatLine: (threadId, text, job) =>
        Effect.sync(() => {
          lines.push(`${threadId}: ${text}`);
          if (job !== undefined) ended.push(job);
        }),
      notify: (threadId, text) => Effect.sync(() => notices.push(`${threadId}: ${text}`)),
      changed: Effect.void,
      log: () => Effect.void,
      now: () => clock.now,
      ...extra,
    });
    return { jobs, lines, notices, ended };
  });

const bash = (id: string, command: string): AgentEvent => ({
  type: "tool-call",
  toolCallId: id,
  name: "Bash",
  input: { command, run_in_background: true },
});
const launched = (id: string, output: string): AgentEvent => ({ type: "tool-result", toolCallId: id, output, isError: false });

test("a background shell running when its chat's session ends is cut: chat line, one notice, the next turn told once", async () => {
  const dir = freshDir();
  const log = join(dir, "build.output");
  writeFileSync(log, `${Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join("\n")}\nerror: still compiling\n`);
  const clock = { now: Date.parse("2026-12-17T10:00:00Z") };
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs, lines, notices } = yield* setup(clock);
      yield* jobs.observe("t1", bash("b1", "pnpm run build:all"));
      yield* jobs.observe("t1", launched("b1", `Command running in background with ID: s1. Output is being written to: ${log}`));
      yield* jobs.shell("t1", { toolCallId: "b1", taskId: "s1", state: "running" });
      // A quick one that finished on its own is never cut.
      yield* jobs.observe("t1", bash("b2", "echo hi"));
      yield* jobs.shell("t1", { toolCallId: "b2", taskId: "s2", state: "done" });
      // A foreground Bash call is no job.
      yield* jobs.observe("t1", { type: "tool-call", toolCallId: "b3", name: "Bash", input: { command: "ls" } });
      expect(jobs.running("t1").map((j) => [j.kind, j.command, j.state])).toEqual([["shell", "pnpm run build:all", "running"]]);

      // Twelve minutes later the owner closes the chat's session.
      clock.now += 12 * 60_000 + 3_000;
      jobs.expectEnd("t1", "chat-closed");
      yield* jobs.sessionEnded("t1");

      const row = yield* Jobs.byToolCall("t1", "b1");
      expect(row?.state).toBe("cut");
      expect(row?.reason).toBe("the thread was closed");
      expect(jobs.running("t1")).toEqual([]);
      expect(lines).toEqual([
        "t1: Background job 'echo hi' finished after 0s.",
        "t1: Background job 'pnpm run build:all' was cut when the thread was closed.",
      ]);
      expect(notices).toEqual(["t1: Background job 'pnpm run build:all' was cut when the thread was closed."]);

      const note = yield* jobs.turnNote("t1");
      expect(note).toContain("`pnpm run build:all`: ran 12m 3s, cut when the thread was closed.");
      expect(note).toContain("error: still compiling");
      expect(note).not.toContain("step 1\n");
      expect(note).toContain("board_run_job");
      // Told once.
      expect(yield* jobs.turnNote("t1")).toBeNull();
      // A second session end has nothing left to cut: no second line or notice.
      yield* jobs.sessionEnded("t1");
      expect(notices).toHaveLength(1);
    }),
  );
});

test("a background subagent is cut too, before the session's own failed signal; board jobs never are", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-17T10:00:00Z") };
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs, notices } = yield* setup(clock);
      yield* jobs.observe("t2", { type: "subagent", toolCallId: "a1", taskId: "k1", description: "Run the e2e suite", state: "running", background: true });
      yield* Jobs.insert({ id: "board-1", threadId: "t2", kind: "board", toolCallId: null, command: "make release", startedAt: new Date(clock.now).toISOString() });
      jobs.expectEnd("t2", "card-ended");
      yield* jobs.sessionEnded("t2");
      // The adapter's end signal after the close changes nothing.
      yield* jobs.observe("t2", { type: "subagent", toolCallId: "a1", taskId: "k1", description: "", state: "failed", background: true });
      expect((yield* Jobs.byToolCall("t2", "a1"))?.state).toBe("cut");
      expect((yield* Jobs.get("board-1"))?.state).toBe("running");
      expect(notices).toEqual(["t2: Background job 'Run the e2e suite' was cut when the card's run ended."]);
    }),
  );
});

test("at boot, jobs the last quit left running are cut as the app's quit", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-17T10:00:00Z") };
  await run(dir, () =>
    Effect.gen(function* () {
      const first = yield* setup(clock);
      yield* first.jobs.observe("t3", bash("b1", "cargo build --release"));
      yield* first.jobs.observe("t3", bash("b2", "npm test"));
      // The app quits (nothing is cut then); the next boot finds both running.
      const next = yield* setup(clock);
      yield* next.jobs.recoverAtBoot;
      // Each job has its own line in the chat; the owner's notice stays one.
      expect(next.lines).toEqual([
        "t3: Background job 'cargo build --release' was cut when the app quit.",
        "t3: Background job 'npm test' was cut when the app quit.",
      ]);
      expect(next.notices).toEqual(["t3: Background jobs 'cargo build --release' and 1 more were cut when the app quit."]);
      expect(next.notices).toHaveLength(1);
    }),
  );
});

test("the output file a background Bash result names, and the cut line's wording", () => {
  expect(outputFileOf("Command running in background with ID: b7. Output is being written to: /tmp/x/b7.output")).toBe("/tmp/x/b7.output");
  expect(outputFileOf("nothing here")).toBeUndefined();
  expect(cutLine(["a".repeat(200)], "the app quit")).toMatch(/^Background job 'a{79}…' was cut when the app quit\.$/);
});

test("AFT-573: clearExpected drops a stale expected close reason so a later unrelated close does not inherit it", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-17T10:00:00Z") };
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs, lines } = yield* setup(clock);
      yield* jobs.observe("t-clear", bash("b1", "sleep 60"));
      jobs.expectEnd("t-clear", "turn-stopped");
      jobs.clearExpected("t-clear");
      yield* jobs.sessionEnded("t-clear");
      expect(lines).toEqual(["t-clear: Background job 'sleep 60' was cut when the agent's session ended."]);
    }),
  );
});

test("a background shell is named as the agent named it, says how far it is, and ends with what it printed", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-24T10:00:00Z") };
  let log = "Running 13 tests using 1 worker\n";
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs, ended } = yield* setup(clock, { readTail: async () => log });
      yield* jobs.observe("t5", {
        type: "tool-call",
        toolCallId: "b1",
        name: "Bash",
        input: { command: "pnpm e2e checkout", description: "Test the checkout.", run_in_background: true },
      });
      yield* jobs.observe("t5", { type: "tool-result", toolCallId: "b1", output: "Output is being written to: /tmp/x/b1.output", isError: false });
      yield* jobs.refreshProgress;
      expect(jobs.running("t5").map((j) => [j.title, j.note])).toEqual([["Test the checkout", undefined]]);
      log += "[5/13] pay.spec.ts\n[6/13] receipt.spec.ts\n";
      yield* jobs.refreshProgress;
      expect(jobs.running("t5").map((j) => j.note)).toEqual(["6 of 13"]);
      log = "13 checks, 8 failed";
      clock.now += 268_000;
      yield* jobs.shell("t5", { toolCallId: "b1", taskId: "k1", state: "failed" });
      expect(jobs.running("t5")).toEqual([]);
      expect(ended).toMatchObject([
        { title: "Test the checkout", command: "pnpm e2e checkout", state: "failed", ranMs: 268_000, output: "13 checks, 8 failed", logFile: "/tmp/x/b1.output" },
      ]);
    }),
  );
});

test("stopping a background shell stops the agent's own task, and it ends as stopped", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-24T10:00:00Z") };
  const asked: string[] = [];
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs, ended } = yield* setup(clock, { stopTask: (threadId, taskId) => Effect.sync(() => void asked.push(`${threadId}:${taskId}`)) });
      yield* jobs.observe("t6", bash("b1", "pnpm dev"));
      yield* jobs.shell("t6", { toolCallId: "b1", taskId: "k7", state: "running" });
      const id = jobs.running("t6")[0]!.id;
      // Another thread's job is not this thread's to stop.
      expect(yield* jobs.stop("t1", id)).toBe(false);
      expect(yield* jobs.stop("t6", id)).toBe(true);
      expect(asked).toEqual(["t6:k7"]);
      yield* jobs.shell("t6", { toolCallId: "b1", taskId: "k7", state: "failed" });
      expect(ended.map((j) => j.state)).toEqual(["stopped"]);
      expect((yield* Jobs.byToolCall("t6", "b1"))?.state).toBe("stopped");
    }),
  );
});

test("how far a job is comes only from a count", () => {
  expect(progressOf("[1/13] a\n[6/13] b")).toBe("6 of 13");
  expect(progressOf("test 3 of 20 done")).toBe("3 of 20");
  expect(progressOf("2026/12/24 build 1/0 src/3/4 v1/2.5")).toBeUndefined();
  expect(progressOf("8/3")).toBeUndefined();
});

test("a job that listens on a port it names says which, while it runs and once it ended", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-30T10:00:00Z") };
  const asked: Array<ReadonlyArray<number>> = [];
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs, ended } = yield* setup(clock, {
        turnOf: (threadId) => `turn-of-${threadId}`,
        findPort: async (named) => {
          asked.push(named);
          return named.includes(8765) ? { port: 8765, beganAt: clock.now + 500 } : null;
        },
      });
      // The port stands past what the row keeps of the command.
      yield* jobs.observe("t1", bash("b1", `cd /${"deep/".repeat(20)} && python3 -m http.server 8765`));
      yield* jobs.observe("t1", bash("b2", "npm run build"));
      yield* jobs.refreshProgress;
      expect(jobs.running("t1").map((j) => j.port)).toEqual([8765, undefined]);
      expect(jobs.running("t1").map((j) => j.turnId)).toEqual(["turn-of-t1", "turn-of-t1"]);
      yield* jobs.refreshProgress;
      // Found once, and never looked for in a job that names none.
      expect(asked).toEqual([[8765]]);
      yield* jobs.cut("t1", "app-quit");
      expect(ended.map((j) => j.port)).toEqual([8765, undefined]);
    }),
  );
});

test("a port belongs to the server, not to the job that waits for it or the test run that starts one", async () => {
  const dir = freshDir();
  const clock = { now: Date.parse("2026-12-30T10:00:00Z") };
  const served = clock.now + 11_000;
  await run(dir, () =>
    Effect.gen(function* () {
      const { jobs } = yield* setup(clock, { findPort: async (named, startedAt) => (named.includes(3000) && served >= startedAt ? { port: 3000, beganAt: served } : null) });
      yield* jobs.observe("t1", bash("b1", "until curl -s localhost:3000; do sleep 1; done"));
      yield* jobs.observe("t1", bash("b2", "npx playwright test --port 3000"));
      clock.now += 10_000;
      yield* jobs.observe("t2", bash("b3", "npx serve -l 3000"));
      yield* jobs.refreshProgress;
      expect(jobs.running("t1").map((j) => j.port)).toEqual([undefined, undefined]);
      expect(jobs.running("t2").map((j) => j.port)).toEqual([3000]);
    }),
  );
});
