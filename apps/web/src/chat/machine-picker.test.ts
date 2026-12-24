import { MACHINES_COPY, type Machine, type SshHost } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { blockedBy, groupMachines, sshFailureAction, wakeable } from "./machine-groups";

const machine = (over: Partial<Machine>): Machine => ({
  id: "h1",
  kind: "mac",
  name: "Studio",
  state: "done",
  route: "lan",
  routes: ["lan"],
  notices: [],
  problem: null,
  lastSeenAt: null,
  connected: true,
  ...over,
});

const sshHost = (over: Partial<SshHost>): SshHost => ({
  alias: "box",
  hostName: null,
  user: null,
  port: null,
  proxyJump: null,
  identityFiles: [],
  source: "config",
  state: "not-connected",
  failure: null,
  machineId: null,
  runsAs: null,
  ...over,
});

describe("machine picker", () => {
  test("own machines first (Macs and servers, never this Mac), cloud hosts apart", () => {
    const list = [
      machine({ id: "self", kind: "this-mac", name: "My Mac" }),
      machine({ id: "c1", kind: "cloud", name: "cloud-1" }),
      machine({ id: "m1", kind: "mac", name: "Studio" }),
      machine({ id: "s1", kind: "server", name: "build-box" }),
    ];
    const { own, cloud } = groupMachines(list);
    expect(own.map((m) => m.id)).toEqual(["m1", "s1"]);
    expect(cloud.map((m) => m.id)).toEqual(["c1"]);
  });

  test("a machine takes the thread only when connected, reachable and without a problem", () => {
    expect(blockedBy(machine({}))).toBeNull();
    expect(blockedBy(machine({ state: "working" }))).toBeNull();
    expect(blockedBy(machine({ state: "unknown" }))).toBeNull();
    expect(blockedBy(machine({ connected: false }))).toBe(MACHINES_COPY.noRoute);
    expect(blockedBy(machine({ state: "offline" }))).toBe(MACHINES_COPY.states.offline);
    expect(blockedBy(machine({ state: "asleep", kind: "cloud" }))).toBe(MACHINES_COPY.states.asleep);
    expect(blockedBy(machine({ problem: "version-mismatch" }))).toBe(MACHINES_COPY.problems["version-mismatch"]);
  });

  test("only a paired cloud host asleep with no problem is woken by its pick", () => {
    expect(wakeable(machine({ kind: "cloud", state: "asleep" }))).toBe(true);
    expect(wakeable(machine({ kind: "cloud", state: "done" }))).toBe(false);
    expect(wakeable(machine({ kind: "cloud", state: "asleep", connected: false }))).toBe(false);
    expect(wakeable(machine({ kind: "cloud", state: "asleep", problem: "host-signed-out" }))).toBe(false);
    expect(wakeable(machine({ kind: "mac", state: "asleep" }))).toBe(false);
  });

  // AFT-644: the SSH hosts never connected are offered under "Your machines", each once.
  test("SSH hosts not connected yet are offered; a connected one (a machine already) is not listed twice", () => {
    const list = [machine({ id: "s1", kind: "server", name: "box" })];
    const hosts = [
      sshHost({ alias: "fresh" }),
      sshHost({ alias: "box", state: "connected", machineId: "s1" }),
      sshHost({ alias: "gone", state: "not-connected", machineId: "s1" }),
      sshHost({ alias: "broken", state: "failed", failure: { reason: "auth-failed", detail: "" } }),
      sshHost({ alias: "fresh", source: "known-hosts" }),
    ];
    const { own, ssh } = groupMachines(list, hosts);
    expect(own.map((m) => m.id)).toEqual(["s1"]);
    expect(ssh.map((h) => h.alias)).toEqual(["fresh", "broken"]);
  });

  test("a host connected but not yet in the machine list is not offered as not connected", () => {
    expect(groupMachines([], [sshHost({ alias: "box", state: "connected", machineId: "s9" })]).ssh).toEqual([]);
    expect(groupMachines([], [sshHost({ alias: "box", state: "connecting" })]).ssh.map((h) => h.alias)).toEqual(["box"]);
  });

  test("a final SSH failure offers its way out: a terminal for a prompt, Settings for the rest", () => {
    expect(sshFailureAction("needs-input")).toBe("terminal");
    expect(sshFailureAction("host-key-unknown")).toBe("settings");
    expect(sshFailureAction("auth-failed")).toBe("settings");
    expect(sshFailureAction("not-signed-in")).toBe("settings");
    expect(sshFailureAction("unreachable")).toBeNull();
  });
});
