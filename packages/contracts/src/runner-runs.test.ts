import { describe, expect, test } from "vite-plus/test";
import { DEFAULT_COLUMN_PLACEMENT, type MachineCapabilities, type PlacementCandidate } from "./runner-machines.js";
import { pickRunPlace, placementColumnForRun, runnerLostText, runnerRefusalText } from "./runner-runs.js";

const caps = (over: Partial<MachineCapabilities> = {}): MachineCapabilities => ({
  os: "linux",
  arch: "x64",
  osVersion: null,
  cpuModel: null,
  cores: 8,
  memTotal: 16e9,
  testSlots: { total: 2, free: 2 },
  xcode: null,
  simulators: null,
  docker: "27.0",
  display: false,
  node: "24.1.0",
  packageManagers: [],
  services: [],
  probedAt: "2026-12-21T00:00:00.000Z",
  ...over,
});

const mac: PlacementCandidate = { id: "mac", name: "This Mac", isThisMac: true, reachable: true, capabilities: caps({ os: "darwin", testSlots: { total: 3, free: 3 } }) };
const box = (id: string, over: Partial<PlacementCandidate> = {}, c: Partial<MachineCapabilities> = {}): PlacementCandidate => ({
  id,
  name: id,
  isThisMac: false,
  reachable: true,
  capabilities: caps(c),
  ...over,
});

describe("placementColumnForRun", () => {
  test("first and fix runs use Implement's placement; review its own; tests and set-up stay here", () => {
    for (const k of ["first", "fix"] as const) expect(placementColumnForRun(k)).toBe("implement");
    // They continue the thread's own conversation (its session lives on this Mac).
    for (const k of ["continue", "resume", "reply"] as const) expect(placementColumnForRun(k)).toBeNull();
    expect(placementColumnForRun("review")).toBe("review");
    expect(placementColumnForRun("test")).toBeNull();
    expect(placementColumnForRun("setup")).toBeNull();
  });
});

describe("pickRunPlace", () => {
  test("the default never leaves this Mac", () => {
    expect(pickRunPlace(DEFAULT_COLUMN_PLACEMENT, [mac, box("vps")])).toEqual({ where: "local" });
  });

  test("any: a qualifying runner first, the one with the most free slots", () => {
    const any = { ...DEFAULT_COLUMN_PLACEMENT, scope: "any" as const };
    const place = pickRunPlace(any, [mac, box("a", {}, { testSlots: { total: 2, free: 1 } }), box("b", {}, { testSlots: { total: 4, free: 3 } })]);
    expect(place).toEqual({ where: "runner", machineId: "b", name: "b" });
  });

  test("chosen with needs: an unreachable or unfit runner is skipped; this Mac when it qualifies", () => {
    const chosen = { scope: "chosen" as const, machineIds: ["mac", "vps", "pi"], os: [], needs: ["docker" as const] };
    expect(pickRunPlace(chosen, [mac, box("vps", { reachable: false }), box("pi", {}, { docker: null })])).toEqual({ where: "local" });
  });

  test("linux only, no runner reachable: the run waits, saying why", () => {
    const linux = { scope: "any" as const, machineIds: [], os: ["linux" as const], needs: [] };
    const place = pickRunPlace(linux, [mac, box("vps", { reachable: false })]);
    expect(place.where).toBe("wait");
    if (place.where === "wait") expect(place.reasons.join("\n")).toContain("Not connected now");
  });

  test("a runner already busy with runs sent from here is skipped", () => {
    const any = { ...DEFAULT_COLUMN_PLACEMENT, scope: "any" as const, os: ["linux" as const] };
    const runner = box("vps", {}, { testSlots: { total: 1, free: 1 } });
    expect(pickRunPlace(any, [mac, runner], new Map([["vps", 1]])).where).toBe("wait");
    expect(pickRunPlace(any, [mac, runner]).where).toBe("runner");
  });
});

test("refusal and lost copy name the machine", () => {
  expect(runnerRefusalText("no-account", "vps")).toContain("No agent account is signed in on vps");
  expect(runnerLostText("vps", "RUN-1")).toContain("Lost vps");
  expect(runnerLostText("vps", "RUN-1")).toContain("aftermath/rr-run-1");
});
