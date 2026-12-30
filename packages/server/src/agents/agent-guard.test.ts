import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, expect, test } from "vite-plus/test";
import { processTable } from "../kanban/suite-pids.js";
import { guarded, PS_RUNS } from "../test-support/tools.js";
import { type AgentGuard, makeAgentGuard } from "./agent-guard.js";

/** Real processes: the guard's pipe is closed the way the kernel closes it when the server dies. */
const psTest = guarded("ps", PS_RUNS);

const children: ChildProcess[] = [];
const pids = new Set<number>();
let guard: AgentGuard | undefined;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const gone = async (list: ReadonlyArray<number>, ms: number): Promise<boolean> => {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(50)) if (!list.some(isAlive)) return true;
  return false;
};

/** A shell running `script` with a `sleep` below it: an agent CLI and its command. */
const agent = async (script = "sleep 60 & wait"): Promise<{ root: number; command: number }> => {
  const child = spawn("/bin/sh", ["-c", script], { stdio: "ignore" });
  children.push(child);
  const root = child.pid!;
  for (let i = 0; i < 100; i += 1) {
    for (const [pid, row] of (await processTable()) ?? []) {
      if (row.ppid !== root) continue;
      pids.add(pid);
      return { root, command: pid };
    }
    await sleep(50);
  }
  throw new Error("no command below the agent");
};

afterEach(() => {
  guard?.close();
  guard = undefined;
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  pids.clear();
});

psTest("when the server goes, a listed agent and its command end; one it never listed stays", async () => {
  guard = makeAgentGuard(() => undefined);
  const mine = await agent();
  const other = await agent();
  guard.add(mine.root);
  await sleep(300);
  expect([mine.root, mine.command].every(isAlive), "nothing ends while the server lives").toBe(true);
  guard.close();
  expect(await gone([mine.root, mine.command], 5_000)).toBe(true);
  expect([other.root, other.command].every(isAlive)).toBe(true);
});

psTest("an agent that ignores SIGTERM is killed after the grace, with its command", async () => {
  guard = makeAgentGuard(() => undefined);
  const stubborn = await agent("trap '' TERM; sleep 60 & wait");
  guard.add(stubborn.root);
  guard.close();
  expect(await gone([stubborn.root, stubborn.command], 5_000)).toBe(true);
});

psTest("an agent the server saw exit is off the list: its number is never signalled", async () => {
  guard = makeAgentGuard(() => undefined);
  const ended = await agent();
  const mine = await agent();
  guard.add(ended.root);
  guard.add(mine.root);
  guard.remove(ended.root);
  guard.close();
  expect(await gone([mine.root, mine.command], 5_000)).toBe(true);
  await sleep(1_300);
  expect([ended.root, ended.command].every(isAlive)).toBe(true);
});
