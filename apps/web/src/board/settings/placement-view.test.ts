import { DEFAULT_COLUMN_PLACEMENT, type Machine, type MachineCapabilities } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { capabilitiesLine } from "@/machines/machine-words";
import { candidateOf, columnView, withMachine, withNeed, withOs } from "./placement-view";

const mac: MachineCapabilities = {
  os: "darwin",
  arch: "arm64",
  osVersion: "macOS 26.1",
  cpuModel: "Apple M4",
  cores: 10,
  memTotal: 32 * 1024 ** 3,
  testSlots: { total: 3, free: 2 },
  xcode: "26.1",
  simulators: 4,
  docker: null,
  display: true,
  node: "24.1.0",
  packageManagers: [
    { name: "pnpm", version: "10.0.0" },
    { name: "npm", version: "11.0.0" },
  ],
  services: ["postgres"],
  probedAt: "2026-12-19T00:00:00.000Z",
};
const linuxCaps: MachineCapabilities = { ...mac, os: "linux", arch: "x64", osVersion: "Ubuntu 24.04", xcode: null, simulators: null, docker: "27.3.1", display: false, testSlots: null, packageManagers: [], services: [] };

const row = (over: Partial<Machine>): Machine => ({
  id: "x",
  kind: "server",
  name: "x",
  state: "done",
  route: "direct",
  routes: ["direct"],
  notices: [],
  problem: null,
  lastSeenAt: null,
  connected: true,
  ...over,
});
const thisMac = row({ id: "me", kind: "this-mac", name: "Studio", route: null, routes: [], capabilities: mac });
const box = row({ id: "box", name: "Build box", capabilities: linuxCaps });

describe("runner machines in board settings", () => {
  it("this Mac is always reachable; another machine only while its link is up", () => {
    expect(candidateOf(thisMac)).toMatchObject({ isThisMac: true, reachable: true });
    expect(candidateOf(box).reachable).toBe(true);
    expect(candidateOf({ ...box, route: null }).reachable).toBe(false);
  });

  it("the default column: this Mac qualifies, the others say why not", () => {
    const view = columnView(DEFAULT_COLUMN_PLACEMENT, [thisMac, box]);
    expect(view.unmet).toBe(false);
    expect(view.rows.map((r) => [r.machineId, r.qualifies])).toEqual([
      ["me", true],
      ["box", false],
    ]);
  });

  it("a requirement no machine meets is shown as such; machines never connected to are left out", () => {
    const ios = withNeed(withOs({ ...DEFAULT_COLUMN_PLACEMENT, scope: "any" }, "linux", true), "xcode", true);
    const listed = row({ id: "far", name: "Far", connected: false, capabilities: { ...linuxCaps, xcode: "26.1" } });
    const view = columnView(ios, [thisMac, box, listed]);
    expect(view.unmet).toBe(true);
    expect(view.rows.map((r) => r.machineId)).toEqual(["me", "box"]);
    expect(view.rows[1]!.reasons).toEqual(["No Xcode"]);
  });

  it("toggles keep each value once", () => {
    const p = withMachine(withMachine({ ...DEFAULT_COLUMN_PLACEMENT, scope: "chosen" }, "box", true), "box", true);
    expect(p.machineIds).toEqual(["box"]);
    expect(withMachine(p, "box", false).machineIds).toEqual([]);
  });

  it("a machine's capabilities in one line, naming only what it has", () => {
    expect(capabilitiesLine(mac)).toBe("macOS 26.1 · arm64 · 10 cores · 32 GB · 2 of 3 test slots free · Xcode 26.1 · 4 simulators · display · Node 24.1.0 · pnpm, npm · postgres");
    expect(capabilitiesLine(linuxCaps)).toBe("Ubuntu 24.04 · x64 · 10 cores · 32 GB · Docker 27.3.1 · Node 24.1.0");
  });
});
