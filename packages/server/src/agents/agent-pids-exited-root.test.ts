import { spawn } from "node:child_process";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { ProcRow } from "../kanban/suite-pids.js";
import { agentChildHooks, sweepThread } from "./agent-pids.js";

/**
 * Follow-up S1: a root that exited by the time the first walk runs (its pid free for reuse) never
 * seeds that walk. The `ps` table here claims a live bystander process is the exited root's child,
 * as it would after the root's pid was reused by the bystander's parent.
 */

const FAKE_ROOT = 4_000_000; // Above any real pid: never signalled even if it were.
let onTable: () => Map<number, ProcRow> = () => new Map();

vi.mock("../kanban/suite-pids.js", () => ({ processTable: async () => onTable() }));

afterEach(() => {
  vi.restoreAllMocks();
});

test("sweep-ignores-descendants-of-an-exited-root", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const bystander = spawn("/bin/sh", ["-c", "sleep 60"], { stdio: "ignore" });
  if (bystander.pid === undefined) throw new Error("spawn failed");
  const pid = bystander.pid;
  let exited = false;
  bystander.once("exit", () => {
    exited = true;
  });
  agentChildHooks.onChildSpawned(FAKE_ROOT, "exited-root");
  onTable = () => {
    // The root exits while `ps` runs; the table then shows its (reused) pid as the bystander's parent.
    agentChildHooks.onChildExited(FAKE_ROOT);
    return new Map([[pid, { ppid: FAKE_ROOT, pgid: pid, startedAt: 1 }]]);
  };

  const signalled = await sweepThread("exited-root", 200);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const alive = !exited;
  bystander.kill("SIGKILL");

  expect(signalled).toBe(0);
  expect(alive).toBe(true);
});
