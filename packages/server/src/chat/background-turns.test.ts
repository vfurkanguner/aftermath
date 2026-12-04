import type { AgentAdapter } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { isOwnerReply } from "../kanban/engine.js";
import { UNPROMPTED_ORIGIN, holdsForBackground, makeBackgroundTurns, type TurnStarter } from "./background-turns.js";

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

test("an unprompted turn refused before the agent ran drops its work instead of starting again forever", async () => {
  // The agent keeps its work waiting until a session close drops it.
  let pending = true;
  const closed: string[] = [];
  const adapter = {
    pendingTurn: () => pending,
    closeThread: (threadId: string) => {
      closed.push(threadId);
      pending = false;
    },
  } as unknown as AgentAdapter;
  let sends = 0;
  const background: ReturnType<typeof makeBackgroundTurns> = makeBackgroundTurns({
    blocked: () => false,
    adapterOf: () => Effect.succeed(adapter),
    // The engine refuses the turn before the adapter runs (a sandbox check, say); as its turn
    // ends, it reports the turn and checks for waiting work again.
    sendUnprompted: (threadId) =>
      Effect.suspend(() => {
        sends += 1;
        if (sends > 3) return Effect.die("looped");
        background.afterUnprompted(threadId, false, adapter);
        return background.startUnprompted(threadId);
      }),
    taskIdOf: () => undefined,
    log: () => Effect.void,
  });
  await Effect.runPromise(background.startUnprompted("t1"));
  expect(sends).toBe(1);
  expect(closed).toEqual(["t1"]);
});

test("an unprompted turn the agent answered keeps the session (more work may follow)", () => {
  const { background, adapter, calls } = setup();
  background.afterUnprompted("t1", true, adapter);
  expect(calls.closed).toEqual([]);
  // Nothing waiting: nothing to drop either.
  const idle = setup({ pending: false });
  idle.background.afterUnprompted("t1", false, idle.adapter);
  expect(idle.calls.closed).toEqual([]);
});

test("a board run's turn holds for its background subagents; others take their results unprompted", () => {
  expect(holdsForBackground("board")).toBe(true);
  expect(holdsForBackground("owner")).toBe(false);
  expect(holdsForBackground(UNPROMPTED_ORIGIN)).toBe(false);
});
