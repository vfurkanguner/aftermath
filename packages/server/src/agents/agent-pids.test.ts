import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { afterEach, expect, test } from "vite-plus/test";
import { processTable } from "../kanban/suite-pids.js";
import { agentChildHooks, agentPidsOf, endThreadTree, sweepThread } from "./agent-pids.js";

/** Card sub-chats (Task 3): agent pids per thread and the thread sweep. Real child processes. */

/**
 * The sweep reads the process table with `/bin/ps`. A sandbox that cannot run it (Seatbelt refuses
 * `ps` in an agent's Bash and in the merge queue's checks: `spawn EPERM`) skips the tests that
 * need it, as `merge-deps.test.ts` skips without `sandbox-exec`.
 */
const canPs = spawnSync("/bin/ps", ["-o", "pid=", "-p", String(process.pid)]).status === 0;
const psTest = test.skipIf(!canPs);

const children: ChildProcess[] = [];
const extraPids: number[] = [];

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A shell with a `sleep` grandchild, recorded for `threadId` the way the adapter records it. */
const spawnRecorded = (threadId: string): ChildProcess & { pid: number } => {
  const child = spawn("/bin/sh", ["-c", "sleep 60 & wait"], { stdio: "ignore" });
  if (child.pid === undefined) throw new Error("spawn failed");
  const pid = child.pid;
  children.push(child);
  agentChildHooks.onChildSpawned(pid, threadId);
  child.once("exit", () => agentChildHooks.onChildExited(pid));
  return child as ChildProcess & { pid: number };
};

/** The `sleep` grandchild of `pid`, once the shell has started it. */
const grandchildOf = async (pid: number): Promise<number> => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const table = await processTable();
    for (const [candidate, row] of table ?? []) if (row.ppid === pid) return candidate;
    await sleep(50);
  }
  throw new Error("no grandchild");
};

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid !== undefined) agentChildHooks.onChildExited(child.pid);
    child.kill("SIGKILL");
  }
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

psTest("sweep-kills-claude-and-descendants", async () => {
  const child = spawnRecorded("t1");
  const grandchild = await grandchildOf(child.pid);
  extraPids.push(grandchild);
  expect(agentPidsOf("t1")).toContain(child.pid);

  const signalled = await sweepThread("t1", 300);

  expect(signalled).toBeGreaterThanOrEqual(2);
  expect(isAlive(child.pid)).toBe(false);
  expect(isAlive(grandchild)).toBe(false);
});

psTest("end-thread-tree-resolves-once-the-tree-is-signalled-and-the-grandchild-goes", async () => {
  // C1 §8: a failed card turn. The tree is walked while the `claude` stand-in still runs; once
  // `endThreadTree` resolves the adapter closes the session, and nothing below it survives.
  const child = spawnRecorded("t-end");
  const grandchild = await grandchildOf(child.pid);
  extraPids.push(grandchild);

  await endThreadTree("t-end", 300);
  // Resolved after the SIGTERM wave, before the grace: the walk did not wait for it.
  for (let attempt = 0; attempt < 20 && (isAlive(child.pid) || isAlive(grandchild)); attempt += 1) await sleep(25);

  expect(isAlive(child.pid)).toBe(false);
  expect(isAlive(grandchild)).toBe(false);
  // A thread with no live child: resolves at once, nothing signalled.
  await endThreadTree("t-none", 300);
});

psTest("sweep-leaves-other-threads", async () => {
  const first = spawnRecorded("t1");
  const other = spawnRecorded("t2");
  const otherGrandchild = await grandchildOf(other.pid);
  extraPids.push(otherGrandchild);
  await grandchildOf(first.pid);

  await sweepThread("t1", 300);

  expect(isAlive(other.pid)).toBe(true);
  expect(isAlive(otherGrandchild)).toBe(true);
  expect(agentPidsOf("t2")).toContain(other.pid);
  expect(agentPidsOf("t1")).not.toContain(other.pid);
});

psTest("sweep-kills-what-ignores-sigterm", async () => {
  // SIGTERM ignored by the shell and (inherited) by its `sleep`: only the SIGKILL after the grace ends them.
  const child = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 60 & wait"], { stdio: "ignore" });
  if (child.pid === undefined) throw new Error("spawn failed");
  const pid = child.pid;
  children.push(child);
  agentChildHooks.onChildSpawned(pid, "t3");
  child.once("exit", () => agentChildHooks.onChildExited(pid));
  const grandchild = await grandchildOf(pid);
  extraPids.push(grandchild);

  expect(await sweepThread("t3", 200)).toBeGreaterThanOrEqual(2);
  await sleep(100);

  expect(isAlive(pid)).toBe(false);
  expect(isAlive(grandchild)).toBe(false);
  expect(agentPidsOf("t3")).toEqual([]);
});

psTest("sweep-spares-a-root-recorded-after-it-started", async () => {
  // The swept root ignores SIGTERM, so the sweep reaches its SIGKILL phase; during the grace the
  // owner's next turn records a new root for the same thread. Only the snapshot is the sweep's.
  const old = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 60 & wait"], { stdio: "ignore" });
  if (old.pid === undefined) throw new Error("spawn failed");
  const oldPid = old.pid;
  children.push(old);
  agentChildHooks.onChildSpawned(oldPid, "t5");
  old.once("exit", () => agentChildHooks.onChildExited(oldPid));
  extraPids.push(await grandchildOf(oldPid));

  const sweep = sweepThread("t5", 600);
  await sleep(200);
  const fresh = spawnRecorded("t5");
  await sweep;
  await sleep(100);

  expect(isAlive(oldPid)).toBe(false);
  expect(isAlive(fresh.pid)).toBe(true);
  expect(agentPidsOf("t5")).toEqual([fresh.pid]);
});

test("sweep-without-pids-is-zero", async () => {
  expect(await sweepThread("none")).toBe(0);
});

test("a pid spawned without a thread is in no thread", () => {
  const child = spawn("/bin/sh", ["-c", "sleep 60"], { stdio: "ignore" });
  children.push(child);
  const pid = child.pid ?? -1;
  agentChildHooks.onChildSpawned(pid);
  expect(agentPidsOf("t1")).not.toContain(pid);
});
