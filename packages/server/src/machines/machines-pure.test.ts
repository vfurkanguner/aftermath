import { ROUTE_FAILOVER_COOLDOWN_MS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { diagnose, type Probes } from "./diagnosis.js";
import { type KindedRoute, makeFailover } from "./failover.js";
import { fingerprintOf } from "./fingerprint.js";
import { healthNotices } from "./health.js";
import { activityOfWorkspace, isConnecting, machineState, problemOf } from "./state.js";

describe("machine state mapping", () => {
  const idle = { running: 0, waiting: 0 };
  it("this Mac follows its own threads: waiting beats working beats done", () => {
    expect(machineState({ kind: "this-mac", link: undefined, activity: { running: 2, waiting: 1 }, everSeen: true })).toBe("waiting");
    expect(machineState({ kind: "this-mac", link: undefined, activity: { running: 2, waiting: 0 }, everSeen: true })).toBe("working");
    expect(machineState({ kind: "this-mac", link: undefined, activity: idle, everSeen: true })).toBe("done");
  });

  it("is done only when online and its workspace was seen idle", () => {
    expect(machineState({ kind: "mac", link: "online", activity: idle, everSeen: true })).toBe("done");
    // Online, but no workspace view yet: not claimed done.
    expect(machineState({ kind: "mac", link: "online", activity: undefined, everSeen: true })).toBe("unknown");
  });

  it("never reached, or not dialed now: unknown, never done", () => {
    expect(machineState({ kind: "server", link: undefined, activity: undefined, everSeen: false })).toBe("unknown");
    expect(machineState({ kind: "server", link: undefined, activity: idle, everSeen: true })).toBe("unknown");
    expect(machineState({ kind: "mac", link: "connecting", activity: undefined, everSeen: true })).toBe("unknown");
  });

  it("is connecting in its first dial, and until its workspace was seen", () => {
    expect(isConnecting({ link: "connecting", activity: undefined })).toBe(true);
    expect(isConnecting({ link: "online", activity: undefined })).toBe(true);
    expect(isConnecting({ link: "online", activity: idle })).toBe(false);
    expect(isConnecting({ link: "reconnecting", activity: idle })).toBe(false);
    expect(isConnecting({ link: undefined, activity: undefined })).toBe(false);
  });

  it("a machine that is off is not connecting forever: after a failed dial it is offline when it was reached before", () => {
    const failed = { link: "connecting", activity: undefined, dialFailed: true } as const;
    expect(isConnecting(failed)).toBe(false);
    expect(machineState({ kind: "mac", ...failed, everSeen: true })).toBe("offline");
    expect(machineState({ kind: "mac", ...failed, everSeen: false })).toBe("unknown");
    // A cloud host asleep says so, dialed or not.
    expect(isConnecting({ link: "connecting", activity: undefined, asleep: true })).toBe(false);
  });

  it("reconnecting and clock skew are offline; final states are offline with a problem", () => {
    expect(machineState({ kind: "mac", link: "reconnecting", activity: idle, everSeen: true })).toBe("offline");
    expect(machineState({ kind: "mac", link: "clock-skew", activity: undefined, everSeen: true })).toBe("offline");
    expect(machineState({ kind: "server", link: "identity-changed", activity: undefined, everSeen: true })).toBe("offline");
    expect(problemOf("identity-changed")).toBe("identity-changed");
    expect(problemOf("reconnecting")).toBeNull();
  });

  it("a cloud host its control plane stopped is asleep, unless a link is up", () => {
    expect(machineState({ kind: "cloud", link: undefined, activity: undefined, asleep: true, everSeen: true })).toBe("asleep");
    expect(machineState({ kind: "cloud", link: "online", activity: { running: 1, waiting: 0 }, asleep: true, everSeen: true })).toBe("working");
  });

  it("counts a workspace view's running and waiting threads, tolerating junk", () => {
    const view = {
      projects: [
        { threads: [{ status: "running" }, { status: "awaiting-approval" }, { status: "idle" }] },
        { threads: [{ status: "running" }, null, 7] },
        { threads: "nope" },
      ],
    };
    expect(activityOfWorkspace(view)).toEqual({ running: 2, waiting: 1 });
    expect(activityOfWorkspace(null)).toEqual({ running: 0, waiting: 0 });
  });
});

describe("route failover", () => {
  const direct: KindedRoute = { kind: "direct", address: "host.example", port: 443 };
  const lanA: KindedRoute = { kind: "lan", address: "192.168.1.20", port: 5000 };
  const lanB: KindedRoute = { kind: "lan", address: "192.168.1.21", port: 5000 };
  const tail: KindedRoute = { kind: "tailnet", address: "100.64.0.2", port: 5000 };

  it("orders by kind (direct, LAN, Tailscale), keeping the caller's order within a kind", () => {
    const f = makeFailover(() => 0);
    expect(f.order([tail, lanB, direct, lanA])).toEqual([direct, lanB, lanA, tail]);
  });

  it("moves a route that failed behind the others, then lets it back after the cooldown", () => {
    let now = 1_000;
    const f = makeFailover(() => now);
    // direct failed, the LAN answered.
    f.record([direct, lanA, tail], lanA);
    expect(f.order([direct, lanA, tail])).toEqual([lanA, tail, direct]);
    expect(f.failing()).toEqual(new Set(["direct|host.example|443"]));
    now += ROUTE_FAILOVER_COOLDOWN_MS;
    expect(f.order([direct, lanA, tail])).toEqual([direct, lanA, tail]);
    expect(f.failing().size).toBe(0);
  });

  it("when every route failed, each is still tried, in kind order", () => {
    const f = makeFailover(() => 5);
    f.record([direct, lanA, tail], undefined);
    expect(f.order([tail, lanA, direct])).toEqual([direct, lanA, tail]);
  });

  it("a success clears the route's earlier failure", () => {
    const f = makeFailover(() => 5);
    f.record([direct], undefined);
    f.record([direct], direct);
    expect(f.failing().size).toBe(0);
  });
});

describe("staged diagnosis", () => {
  const good: Probes = {
    device: { online: true, localNetwork: "allowed" },
    network: { route: "direct", target: "host.example:443", result: "ok" },
    host: "ok",
    aftermath: "ok",
  };

  it("all four stages pass", () => {
    const stages = diagnose(good);
    expect(stages.map((s) => [s.stage, s.status])).toEqual([
      ["device", "ok"],
      ["network", "ok"],
      ["host", "ok"],
      ["aftermath", "ok"],
    ]);
    expect(stages.every((s) => s.fix === undefined)).toBe(true);
  });

  it("macOS Local Network blocks a LAN machine: the device stage says so, the rest are skipped", () => {
    const stages = diagnose({ ...good, device: { online: true, localNetwork: "denied" }, network: { route: "lan", target: "192.168.1.20:5000", result: "no-route" } });
    expect(stages[0]).toMatchObject({ stage: "device", status: "failed" });
    expect(stages[0]!.fix).toContain("Local Network");
    expect(stages.slice(1).map((s) => s.status)).toEqual(["skipped", "skipped", "skipped"]);
  });

  it("a listed machine this Mac never connected to says so, not that its access was removed", () => {
    const host = diagnose({ ...good, host: "not-connected" })[2]!;
    expect(host).toMatchObject({ stage: "host", status: "failed" });
    expect(host.text).toContain("has not connected to it yet");
    expect(host.fix).toContain("Connect");
    expect(host.text).not.toContain("any more");
  });

  it("Local Network does not matter for a direct route", () => {
    expect(diagnose({ ...good, device: { online: true, localNetwork: "denied" } })[0]!.status).toBe("ok");
  });

  it("each network failure names what the OS said and a fix", () => {
    for (const result of ["refused", "timeout", "not-found", "no-route", "other"] as const) {
      const [, network] = diagnose({ ...good, network: { route: "direct", target: "host.example:443", result } });
      expect(network).toMatchObject({ stage: "network", status: "failed" });
      expect(network!.text).toContain("host.example:443");
      expect(network!.fix).toBeTruthy();
    }
    expect(diagnose({ ...good, network: "no-route-known" })[1]!.status).toBe("failed");
  });

  it("an identity change stops at the host stage", () => {
    const stages = diagnose({ ...good, host: "identity-changed" });
    expect(stages.map((s) => s.status)).toEqual(["ok", "ok", "failed", "skipped"]);
    expect(stages[2]!.fix).toContain("fingerprints");
  });

  it("Aftermath on the host: version, removal, clocks", () => {
    expect(diagnose({ ...good, aftermath: "version-mismatch" })[3]!.fix).toContain("Update");
    expect(diagnose({ ...good, aftermath: "clock-skew" })[3]!.fix).toContain("automatically");
    expect(diagnose({ ...good, aftermath: "no-answer" })[3]!.status).toBe("failed");
  });
});

describe("health notices", () => {
  const healthy = { memTotal: 16e9, memFree: 8e9, diskFree: 100e9, diskTotal: 500e9, load1: 1, cores: 8 };
  it("a healthy machine has none", () => {
    expect(healthNotices(healthy)).toEqual([]);
  });
  it("memory, disk and overload, warn then critical", () => {
    expect(healthNotices({ ...healthy, memFree: 1.2e9 })).toEqual([{ kind: "memory", level: "warn", text: "Memory 93% used" }]);
    expect(healthNotices({ ...healthy, memFree: 0.2e9 })[0]!.level).toBe("critical");
    expect(healthNotices({ ...healthy, diskFree: 3 * 1024 ** 3 })).toEqual([{ kind: "disk", level: "warn", text: "Disk 3.0 GB free" }]);
    expect(healthNotices({ ...healthy, diskFree: 0.5 * 1024 ** 3 })[0]!.level).toBe("critical");
    expect(healthNotices({ ...healthy, load1: 14, cores: 8 })).toEqual([{ kind: "overload", level: "warn", text: "Load 14.0 on 8 cores" }]);
    expect(healthNotices({ ...healthy, load1: 30, cores: 8 })[0]!.level).toBe("critical");
  });
  it("an unknown disk is no notice", () => {
    expect(healthNotices({ ...healthy, diskFree: null, diskTotal: null })).toEqual([]);
  });
});

describe("fingerprints", () => {
  it("are 8 groups of 4, stable, and differ for different keys", () => {
    const a = Buffer.alloc(32, 1).toString("base64url");
    const b = Buffer.alloc(32, 2).toString("base64url");
    expect(fingerprintOf(a)).toMatch(/^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
    expect(fingerprintOf(a)).toBe(fingerprintOf(a));
    expect(fingerprintOf(a)).not.toBe(fingerprintOf(b));
  });
});
