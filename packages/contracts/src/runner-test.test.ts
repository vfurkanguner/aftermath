import { describe, expect, it } from "vite-plus/test";
import { type ColumnPlacement, DEFAULT_COLUMN_PLACEMENT, type MachineCapabilities } from "./runner-machines.js";
import {
  decodeRunnerAnswer,
  decodeRunnerJob,
  pickTestRunner,
  type RunnerCandidate,
  runnerFallsBack,
  runnerRefusedCopy,
  safeRelativePath,
} from "./runner-test.js";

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
  packageManagers: [],
  services: [],
  probedAt: "2026-12-19T00:00:00.000Z",
  ...over,
});

const thisMac: RunnerCandidate = { id: "me", name: "This Mac", isThisMac: true, reachable: true, capabilities: caps(), freeSlots: 0 };
const mini: RunnerCandidate = { id: "mini", name: "Mac mini", isThisMac: false, reachable: true, capabilities: caps(), freeSlots: 2 };
const linux: RunnerCandidate = {
  id: "box",
  name: "Build box",
  isThisMac: false,
  reachable: true,
  capabilities: caps({ os: "linux", xcode: null, simulators: null, display: false }),
  freeSlots: 5,
};
const col = (over: Partial<ColumnPlacement>): ColumnPlacement => ({ ...DEFAULT_COLUMN_PLACEMENT, ...over });

describe("pickTestRunner", () => {
  it("keeps the default placement on this Mac without looking at any machine", () => {
    expect(pickTestRunner(DEFAULT_COLUMN_PLACEMENT, [thisMac, mini, linux])).toEqual({ kind: "this-mac" });
  });

  it("sends the suite to the qualifying runner with the most free slots", () => {
    expect(pickTestRunner(col({ scope: "any" }), [thisMac, mini, linux])).toEqual({ kind: "runner", machineId: "box", name: "Build box" });
  });

  it("Aftermath's own suite (macOS only) never goes to a Linux runner", () => {
    expect(pickTestRunner(col({ scope: "any" }), [thisMac, mini, linux], ["darwin"])).toEqual({ kind: "runner", machineId: "mini", name: "Mac mini" });
    expect(pickTestRunner(col({ scope: "chosen", machineIds: ["box"] }), [thisMac, mini, linux], ["darwin"]).kind).toBe("none");
    expect(pickTestRunner(col({ scope: "any", os: ["linux"] }), [thisMac, linux], ["darwin"])).toEqual({
      kind: "none",
      why: "This project's suite runs only on darwin",
    });
  });

  it("prefers this Mac over a runner with no free slot, and a busy runner over nothing", () => {
    const busy = { ...mini, freeSlots: 0 };
    expect(pickTestRunner(col({ scope: "any" }), [thisMac, busy])).toEqual({ kind: "this-mac" });
    expect(pickTestRunner(col({ scope: "chosen", machineIds: ["mini"] }), [thisMac, busy])).toEqual({ kind: "runner", machineId: "mini", name: "Mac mini" });
  });

  it("says why when no machine qualifies (an unreachable runner)", () => {
    const choice = pickTestRunner(col({ scope: "chosen", machineIds: ["mini"] }), [thisMac, { ...mini, reachable: false }]);
    expect(choice.kind).toBe("none");
    expect(choice.kind === "none" && choice.why).toContain("Mac mini: Not connected now");
  });
});

describe("runnerFallsBack", () => {
  it("falls back to this Mac when it can run the suite", () => {
    expect(runnerFallsBack(col({ scope: "chosen", machineIds: ["box"] }), thisMac)).toBe(true);
  });
  it("never on a Mac without what the column needs, or the OS the project needs", () => {
    expect(runnerFallsBack(col({ scope: "any", needs: ["docker"] }), thisMac)).toBe(false);
    expect(runnerFallsBack(col({ scope: "any" }), { ...thisMac, capabilities: caps({ os: "linux" }) }, ["darwin"])).toBe(false);
  });
});

describe("wire", () => {
  const job = {
    runId: "run-1",
    projectId: "p1",
    projectName: "Shop",
    sha: "a".repeat(40),
    baseSha: "b".repeat(40),
    suiteDir: "e2e",
    command: "pnpm e2e",
    timeoutMs: 60_000,
    app: null,
    sandboxed: true,
    setupCommand: "",
    worktreeFiles: [{ path: ".env", content: "QT0x", mode: 0o600 }],
    services: "",
    extraEnv: { E2E_PARALLEL_RUNS: "1" },
    projectEnv: {},
    idleMs: null,
    keepAllScreenshots: false,
    testInstructions: null,
    repeatTests: null,
  };

  it("decodes a job and refuses unsafe paths, ids and shas", () => {
    expect(decodeRunnerJob(job)).toEqual(job);
    expect(decodeRunnerJob({ ...job, suiteDir: "../x" })).toBeNull();
    expect(decodeRunnerJob({ ...job, worktreeFiles: [{ path: "/etc/passwd", content: "" }] })).toBeNull();
    expect(decodeRunnerJob({ ...job, sha: "main" })).toBeNull();
    expect(decodeRunnerJob({ ...job, runId: "../../x" })).toBeNull();
    expect(decodeRunnerJob({ ...job, extraEnv: { A: 1 } })).toBeNull();
  });

  it("decodes an answer, dropping files with unsafe paths", () => {
    const answer = decodeRunnerAnswer({
      kind: "ran",
      runner: "Mac mini",
      outcome: { kind: "passed" },
      files: [{ path: "report.json", content: "e30=" }, { path: "../evil", content: "" }],
    });
    expect(answer).toEqual({ kind: "ran", runner: "Mac mini", outcome: { kind: "passed" }, files: [{ path: "report.json", content: "e30=" }] });
    expect(decodeRunnerAnswer({ kind: "refused", runner: "Box", stage: "install", message: "no pnpm" })).toEqual({
      kind: "refused",
      runner: "Box",
      stage: "install",
      message: "no pnpm",
    });
    expect(decodeRunnerAnswer({ kind: "refused", stage: "nope" })).toBeNull();
  });

  it("names the stage in the harness error", () => {
    expect(runnerRefusedCopy("Box", "install", "no pnpm")).toBe("Test on Box: the runner could not install the dependencies: no pnpm");
    expect(safeRelativePath("a/b.png")).toBe(true);
    expect(safeRelativePath("a/../b")).toBe(false);
  });
});
