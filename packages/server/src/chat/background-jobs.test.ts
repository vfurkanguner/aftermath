import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Jobs from "../db/background-jobs.js";
import { cutLine, makeBackgroundJobs, outputFileOf } from "./background-jobs.js";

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

const setup = (clock: { now: number }) =>
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const lines: string[] = [];
    const notices: string[] = [];
    const jobs = makeBackgroundJobs({
      withDb: Effect.provideContext(db),
      chatLine: (threadId, text) => Effect.sync(() => lines.push(`${threadId}: ${text}`)),
      notify: (threadId, text) => Effect.sync(() => notices.push(`${threadId}: ${text}`)),
      changed: Effect.void,
      log: () => Effect.void,
      now: () => clock.now,
    });
    return { jobs, lines, notices };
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
      expect(lines).toEqual(["t1: Background job 'pnpm run build:all' was cut when the thread was closed."]);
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
      expect(next.lines).toEqual(["t3: Background jobs 'cargo build --release' and 1 more were cut when the app quit."]);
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
