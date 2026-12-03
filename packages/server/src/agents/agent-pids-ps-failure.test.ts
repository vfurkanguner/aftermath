import { spawn } from "node:child_process";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { agentChildHooks, sweepThread } from "./agent-pids.js";

/** A failed `ps` leaves the thread sweep blind below its roots: that must show in the log. */

vi.mock("../kanban/suite-pids.js", () => ({ processTable: async () => null }));

afterEach(() => {
  vi.restoreAllMocks();
});

test("sweep-logs-when-ps-fails", async () => {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const child = spawn("/bin/sh", ["-c", "sleep 60"], { stdio: "ignore" });
  if (child.pid === undefined) throw new Error("spawn failed");
  const pid = child.pid;
  agentChildHooks.onChildSpawned(pid, "ps-fail");
  child.once("exit", () => agentChildHooks.onChildExited(pid));

  await sweepThread("ps-fail", 300);
  child.kill("SIGKILL");

  expect(lines.some((line) => line.includes("thread sweep ps-fail") && line.includes("descendants unknown"))).toBe(true);
});
