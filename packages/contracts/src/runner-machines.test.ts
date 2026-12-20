import { describe, expect, it } from "vite-plus/test";
import {
  chooseRunner,
  type ColumnPlacement,
  DEFAULT_COLUMN_PLACEMENT,
  defaultProjectPlacement,
  type MachineCapabilities,
  mergeCheckPlacement,
  parseProjectPlacement,
  type PlacementCandidate,
  placementSatisfiable,
  projectPlacementText,
  qualifyMachine,
  qualifyMachines,
} from "./runner-machines.js";

const caps = (over: Partial<MachineCapabilities> = {}): MachineCapabilities => ({
  os: "darwin",
  arch: "arm64",
  osVersion: "macOS 26.1",
  cpuModel: "Apple M4",
  cores: 10,
  memTotal: 32e9,
  testSlots: { total: 3, free: 3 },
  xcode: "26.1",
  simulators: 4,
  docker: null,
  display: true,
  node: "24.1.0",
  packageManagers: [{ name: "pnpm", version: "10.0.0" }],
  services: [],
  probedAt: "2026-12-19T00:00:00.000Z",
  ...over,
});

const thisMac: PlacementCandidate = { id: "me", name: "This Mac", isThisMac: true, reachable: true, capabilities: caps() };
const linux: PlacementCandidate = {
  id: "box",
  name: "Build box",
  isThisMac: false,
  reachable: true,
  capabilities: caps({ os: "linux", arch: "x64", xcode: null, simulators: null, docker: "27.0.1", display: false }),
};
const col = (over: Partial<ColumnPlacement>): ColumnPlacement => ({ ...DEFAULT_COLUMN_PLACEMENT, ...over });

describe("project placement: the default", () => {
  it("runs every column on this Mac only, needing nothing", () => {
    const p = defaultProjectPlacement("p1");
    for (const c of [p.implement, p.review, p.test, p.merge]) expect(c).toEqual({ scope: "this-mac", machineIds: [], os: [], needs: [] });
  });

  it("is what an unset, unreadable or partly broken stored value reads as, column by column", () => {
    expect(parseProjectPlacement("p1", undefined)).toEqual(defaultProjectPlacement("p1"));
    expect(parseProjectPlacement("p1", "{not json")).toEqual(defaultProjectPlacement("p1"));
    const test = col({ scope: "any", os: ["linux", "darwin"], needs: ["docker"] });
    const stored = JSON.stringify({ test, review: { scope: "elsewhere" } });
    const parsed = parseProjectPlacement("p1", stored);
    expect(parsed.test).toEqual(test);
    expect(parsed.review).toEqual(DEFAULT_COLUMN_PLACEMENT);
  });

  it("round-trips through what is stored", () => {
    const p = { ...defaultProjectPlacement("p1"), test: col({ scope: "chosen", machineIds: ["box"], needs: ["docker"] }) };
    expect(parseProjectPlacement("p1", projectPlacementText(p))).toEqual(p);
  });

  it("lets only this Mac qualify, with the reason for the others", () => {
    const [me, box] = qualifyMachines(DEFAULT_COLUMN_PLACEMENT, [thisMac, linux]);
    expect(me).toMatchObject({ qualifies: true, reasons: [] });
    expect(box).toMatchObject({ qualifies: false, reasons: ["Only this Mac may run this column"] });
  });
});

describe("matching a column's requirement", () => {
  it("Aftermath's Test: macOS only", () => {
    const test = col({ scope: "any", os: ["darwin"] });
    expect(qualifyMachine(test, thisMac).qualifies).toBe(true);
    expect(qualifyMachine(test, linux)).toMatchObject({ qualifies: false, reasons: ["Runs Linux; needs macOS"] });
  });

  it("Rovenue's Test: linux or macOS, with Docker", () => {
    const test = col({ scope: "any", os: ["linux", "darwin"], needs: ["docker"] });
    expect(qualifyMachine(test, linux).qualifies).toBe(true);
    expect(qualifyMachine(test, thisMac)).toMatchObject({ qualifies: false, reasons: ["No Docker"] });
  });

  it("names every missing need, and the machines not chosen", () => {
    const c = col({ scope: "chosen", machineIds: ["me"], needs: ["xcode", "simulator", "display"] });
    expect(qualifyMachine(c, linux).reasons).toEqual(["Not one of the chosen machines", "No Xcode", "No iOS simulator", "No display"]);
    expect(qualifyMachine(c, thisMac).qualifies).toBe(true);
  });

  it("does not count a machine that is not connected, or one that never said what it can run", () => {
    const c = col({ scope: "any", needs: ["docker"] });
    expect(qualifyMachine(c, { ...linux, reachable: false })).toMatchObject({ qualifies: false, reasons: ["Not connected now"] });
    expect(qualifyMachine(c, { ...linux, capabilities: undefined })).toMatchObject({ qualifies: false, reasons: ["Has not said what it can run yet"] });
  });

  it("says when no known machine could ever meet the requirement", () => {
    const ios = col({ scope: "any", os: ["linux"], needs: ["xcode"] });
    expect(placementSatisfiable(ios, [thisMac, linux])).toBe(false);
    // An offline machine that meets it still counts: it qualifies again once connected.
    const docker = col({ scope: "any", needs: ["docker"] });
    expect(placementSatisfiable(docker, [thisMac, { ...linux, reachable: false }])).toBe(true);
    expect(placementSatisfiable(DEFAULT_COLUMN_PLACEMENT, [thisMac])).toBe(true);
  });
});

describe("AFT-629: merge checks placed on their own", () => {
  const linux: ColumnPlacement = { scope: "any", machineIds: [], os: ["linux"], needs: [] };
  it("a check with its own placement uses it; any other follows the Merge column; it survives a store and read", () => {
    const p = { ...defaultProjectPlacement("p"), mergeChecks: { "pnpm typecheck": linux } };
    expect(mergeCheckPlacement(p, "pnpm typecheck")).toEqual(linux);
    expect(mergeCheckPlacement(p, "node scripts/check-packaging-externals.mjs")).toEqual(DEFAULT_COLUMN_PLACEMENT);
    expect(mergeCheckPlacement(p, "constructor")).toEqual(DEFAULT_COLUMN_PLACEMENT);
    expect(parseProjectPlacement("p", projectPlacementText(p))).toEqual(p);
    // None placed: nothing stored for them, and none read back.
    expect(projectPlacementText(defaultProjectPlacement("p"))).not.toContain("mergeChecks");
    expect(parseProjectPlacement("p", projectPlacementText(defaultProjectPlacement("p")))).toEqual(defaultProjectPlacement("p"));
  });

  it("a broken check entry is dropped alone", () => {
    const raw = JSON.stringify({ mergeChecks: { good: linux, bad: { scope: "nowhere" }, "": linux } });
    expect(parseProjectPlacement("p", raw).mergeChecks).toEqual({ good: linux });
  });
});

describe("AFT-629: chooseRunner", () => {
  const mac: PlacementCandidate = { id: "this-mac", name: "Studio", isThisMac: true, reachable: true, capabilities: caps() };
  const box = (id: string, free: number, over: Partial<PlacementCandidate> = {}): PlacementCandidate => ({
    id,
    name: id,
    isThisMac: false,
    reachable: true,
    capabilities: caps({ os: "linux", xcode: null, simulators: null, display: false, testSlots: { total: 4, free } }),
    ...over,
  });
  it("this Mac only: this Mac, even when another machine qualifies", () => {
    expect(chooseRunner(DEFAULT_COLUMN_PLACEMENT, [mac, box("a", 4)])).toEqual({ kind: "this-mac" });
  });
  it("any: another machine that qualifies first (the most free slots), this Mac only when none does", () => {
    const any: ColumnPlacement = { scope: "any", machineIds: [], os: [], needs: [] };
    expect(chooseRunner(any, [mac, box("a", 1), box("b", 3)])).toEqual({ kind: "machine", machineId: "b", name: "b" });
    expect(chooseRunner(any, [mac, box("a", 4, { reachable: false })])).toEqual({ kind: "this-mac" });
  });
  it("a macOS-only check stays on a Mac; a Linux-only one with no Linux machine connected runs nowhere, saying why", () => {
    const xcode: ColumnPlacement = { scope: "any", machineIds: [], os: ["darwin"], needs: ["xcode"] };
    expect(chooseRunner(xcode, [mac, box("a", 4)])).toEqual({ kind: "this-mac" });
    const linux: ColumnPlacement = { scope: "chosen", machineIds: ["a"], os: ["linux"], needs: [] };
    const none = chooseRunner(linux, [mac, box("a", 4, { reachable: false })]);
    expect(none).toEqual({ kind: "none", why: "Studio: Not one of the chosen machines, Runs macOS; needs Linux; a: Not connected now" });
  });
});
