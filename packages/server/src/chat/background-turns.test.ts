import type { AgentAdapter } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { isOwnerReply } from "../kanban/engine.js";
import { UNPROMPTED_ORIGIN, makeBackgroundTurns, type TurnStarter } from "./background-turns.js";

/*
 * The engine's side of work an agent does between turns: when an unprompted turn starts and as
 * whom, stopping one subagent, and closing a thread's session. The adapter is a stand-in.
 */

const fakeAdapter = (pending: boolean) => {
  const calls = { stopped: [] as Array<[string, string]>, closed: [] as string[] };
  const adapter = {
    pendingTurn: () => pending,
    stopSubagent: (threadId: string, taskId: string) =>
      Effect.sync(() => {
        calls.stopped.push([threadId, taskId]);
      }),
    closeThread: (threadId: string) => {
      calls.closed.push(threadId);
    },
  } as unknown as AgentAdapter;
  return { adapter, calls };
};

const setup = (opts: { pending?: boolean; blocked?: boolean; gone?: boolean; sendFails?: boolean } = {}) => {
  const { adapter, calls } = fakeAdapter(opts.pending ?? true);
  const sent: Array<[string, TurnStarter | undefined]> = [];
  const logs: string[] = [];
  const background = makeBackgroundTurns({
    blocked: () => opts.blocked === true,
    adapterOf: () => Effect.succeed(opts.gone === true ? undefined : adapter),
    sendUnprompted: (threadId, starter) =>
      opts.sendFails === true
        ? Effect.fail("busy")
        : Effect.sync(() => {
            sent.push([threadId, starter]);
          }),
    taskIdOf: (_threadId, runId) => (runId === "run-1" ? "task-1" : undefined),
    log: (line) =>
      Effect.sync(() => {
        logs.push(line);
      }),
  });
  return { background, adapter, calls, sent, logs };
};

const remoteStarter: TurnStarter = {
  caller: "remote-non-owner",
  accountId: "acc-remote",
  turnMcpServers: { e2e: { type: "stdio", command: "e2e", args: ["mcp"], env: {} } },
};

test("an unprompted turn starts for waiting work and runs as the last turn's starter", async () => {
  const { background, sent } = setup();
  background.noteStarter("t1", remoteStarter);
  await Effect.runPromise(background.startUnprompted("t1"));
  expect(sent).toEqual([["t1", remoteStarter]]);
});

test("no unprompted turn without waiting work, while the thread is busy or held, or once it is gone", async () => {
  for (const opts of [{ pending: false }, { blocked: true }, { gone: true }]) {
    const { background, sent, logs } = setup(opts);
    await Effect.runPromise(background.startUnprompted("t1"));
    expect(sent).toEqual([]);
    // Nothing to report: these are expected states, not failures.
    expect(logs).toEqual([]);
  }
});

test("a send that fails is logged, never raised; a forgotten thread has no starter", async () => {
  const { background, logs } = setup({ sendFails: true });
  background.noteStarter("t1", remoteStarter);
  await Effect.runPromise(background.startUnprompted("t1"));
  expect(logs).toEqual(["thread t1 unprompted turn not started"]);
  background.forget("t1");
  expect(background.starterOf("t1")).toBeUndefined();
});

test("a subagent is stopped by its line's task; an unknown line stops nothing", async () => {
  const { background, calls } = setup();
  await Effect.runPromise(background.stopSubagent("t1", "run-1"));
  await Effect.runPromise(background.stopSubagent("t1", "run-unknown"));
  expect(calls.stopped).toEqual([["t1", "task-1"]]);
});

test("closing a thread closes its agent session", () => {
  const { background, adapter, calls } = setup();
  background.closeThread("t1", adapter);
  expect(calls.closed).toEqual(["t1"]);
});

test("the board reads only the owner's own turn as a reply: never an unprompted one", () => {
  expect(UNPROMPTED_ORIGIN).toBe("agent");
  expect(isOwnerReply(UNPROMPTED_ORIGIN)).toBe(false);
  expect(isOwnerReply("board")).toBe(false);
  expect(isOwnerReply("owner")).toBe(true);
});
