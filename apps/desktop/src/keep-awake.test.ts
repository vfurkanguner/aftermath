import { EventEmitter } from "node:events";
import { beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * Keep the Mac awake (Settings › Power): an "on" from the server holds a `caffeinate -dims -w <pid>`
 * (display sleep and the screen saver, system sleep on AC, which Electron's idle-sleep blocker alone does not stop) beside the
 * Electron blocker; "off" lets both go; a repeated "on" never starts a second one.
 */

const blockers = vi.hoisted(() => ({ started: new Set<number>(), next: 1 }));
vi.mock("electron", () => ({
  powerSaveBlocker: {
    start: () => {
      const id = blockers.next++;
      blockers.started.add(id);
      return id;
    },
    isStarted: (id: number) => blockers.started.has(id),
    stop: (id: number) => blockers.started.delete(id),
  },
}));

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn(() => {
    this.signalCode = "SIGTERM";
    this.emit("exit", null, "SIGTERM");
    return true;
  });
  unref = vi.fn();
}
const spawned = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: string[]; child: unknown }[],
}));
vi.mock("node:child_process", () => ({
  spawn: (cmd: string, args: string[]) => {
    const child = new FakeChild();
    spawned.calls.push({ cmd, args, child });
    return child;
  },
}));

const load = async () => {
  vi.resetModules();
  return import("./keep-awake.js");
};

beforeEach(() => {
  blockers.started.clear();
  spawned.calls.length = 0;
});

test.skipIf(process.platform !== "darwin")(
  "on holds caffeinate -dims (display and system) bound to this process and the Electron blocker; off lets both go",
  async () => {
    const { serverKeepAwake } = await load();
    serverKeepAwake(true);
    serverKeepAwake(true);
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0]).toMatchObject({
      cmd: "/usr/bin/caffeinate",
      args: ["-dims", "-w", String(process.pid)],
    });
    expect(blockers.started.size).toBe(1);

    serverKeepAwake(false);
    expect((spawned.calls[0]!.child as FakeChild).kill).toHaveBeenCalledTimes(1);
    expect(blockers.started.size).toBe(0);

    serverKeepAwake(true);
    expect(spawned.calls).toHaveLength(2);
  },
);

test.skipIf(process.platform !== "darwin")(
  "a caffeinate that died is started again on the next on",
  async () => {
    const { serverKeepAwake } = await load();
    serverKeepAwake(true);
    const first = spawned.calls[0]!.child as FakeChild;
    first.exitCode = 1;
    first.emit("exit", 1, null);
    serverKeepAwake(true);
    expect(spawned.calls).toHaveLength(2);
    expect(blockers.started.size).toBe(1);
  },
);

test.skipIf(process.platform !== "darwin")(
  "a pinned test run ignores the server's off",
  async () => {
    const { pinKeepAwake, serverKeepAwake } = await load();
    pinKeepAwake();
    serverKeepAwake(false);
    expect(spawned.calls).toHaveLength(1);
    expect((spawned.calls[0]!.child as FakeChild).kill).not.toHaveBeenCalled();
  },
);
