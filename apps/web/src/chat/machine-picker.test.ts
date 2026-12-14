import { MACHINES_COPY, type Machine } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { blockedBy, groupMachines, wakeable } from "./machine-picker";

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

  test("a machine takes the chat only when connected, reachable and without a problem", () => {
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
});
