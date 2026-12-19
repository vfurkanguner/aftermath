import { MAX_TEST_RUNS_DEFAULT, parseMaxTestRuns, waitingForMachineCopy } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import {
  type MachinePressure,
  type MachineSample,
  machinePressure,
  machineTestRunsDefault,
  parseDarwinSwapUsage,
  parseLinuxPsi,
  parseLinuxSwap,
  parseVmStat,
  type RawReading,
  startMachineSampler,
} from "./machine-load.js";
import { precheckSlotWhy } from "./precheck.js";
import { TestSlots, testWaitingFor } from "./test-slots.js";

/*
 * AFT-632 (2026-12-19): this Mac (M4, 24 GB) ran 5 Electron suites beside agents, a VM and an
 * emulator: load 29–36, swap 16.7 of 17.4 GB used; suites hung and cards queued 3+ hours. The test
 * slots now follow the machine: a default from its memory, and no new suite while it swaps or is
 * overloaded (the first suite always goes).
 */

const GB = 1024 ** 3;

/** The machine of 2026-12-19. */
const INCIDENT: MachineSample = {
  memoryPressureLevel: 2,
  swapOutBytesPerSec: 30 * 1024 ** 2,
  swapUsedBytes: 16.7 * GB,
  swapTotalBytes: 17.4 * GB,
  load1: 34,
  cpus: 10,
};
const IDLE: MachineSample = { memoryPressureLevel: 1, swapOutBytesPerSec: 0, swapUsedBytes: 1 * GB, swapTotalBytes: 4 * GB, load1: 3, cpus: 10 };

test("a suite waits for a slot while the machine swaps, though the limit has room; it goes once the pressure clears", () => {
  let pressure: MachinePressure | null = machinePressure(INCIDENT);
  const slots = new TestSlots<string>(5, () => pressure);
  // Grant: the first suite always goes, whatever the machine.
  expect(slots.take("a")).toBe(true);
  // Hold: 1 of 5 held, yet the second waits, and says why.
  expect(slots.free()).toBe(false);
  expect(slots.take("b")).toBe(false);
  expect(slots.heldByMachine()?.text).toBe("memory pressure (swap 16.7 of 17.4 GB used)");
  expect(slots.size).toBe(1);
  // A holder keeps its slot.
  expect(slots.take("a")).toBe(true);
  // Pressure clears: the next suite goes.
  pressure = machinePressure(IDLE);
  expect(slots.heldByMachine()).toBeNull();
  expect(slots.take("b")).toBe(true);
  // Pressure comes back: nobody already running is stopped; the third waits.
  pressure = machinePressure(INCIDENT);
  expect(slots.take("c")).toBe(false);
  expect(slots.size).toBe(2);
  // Release: down to none held, the next suite goes even under pressure.
  slots.release("a");
  slots.release("b");
  expect(slots.heldByMachine()).toBeNull();
  expect(slots.take("c")).toBe(true);
});

test("at the limit the wait is the limit's, not the machine's", () => {
  const slots = new TestSlots<string>(1, () => machinePressure(INCIDENT));
  expect(slots.take("a")).toBe(true);
  expect(slots.heldByMachine()).toBeNull();
  expect(testWaitingFor({ testSlotFree: slots.free(), machineHeld: slots.heldByMachine() !== null, keyHeld: false, accountLimited: false, wantsTurn: false, agentSlotFree: true })).toBe("test-run");
});

test("a waiting Test run says the machine holds it, and a waiting board_run_e2e says why", () => {
  expect(testWaitingFor({ testSlotFree: false, machineHeld: true, keyHeld: false, accountLimited: false, wantsTurn: false, agentSlotFree: true })).toBe("machine-load");
  expect(waitingForMachineCopy("memory pressure (swap 16.7 of 17.4 GB used)")).toBe("Waiting: memory pressure (swap 16.7 of 17.4 GB used)");
  expect(waitingForMachineCopy(undefined)).toBe("Waiting: the machine is under load");
  expect(
    precheckSlotWhy({ holders: ["card c1's Test run"], limit: 5, dispatchHeld: false, appUrlHeldBy: null, ahead: 0, machine: "machine overloaded (load 34 on 10 CPUs)" }),
  ).toBe("the machine cannot carry another suite now: machine overloaded (load 34 on 10 CPUs)");
});

test("each signal holds new suites on its own, in order: memory pressure, swapping, a full swap, load", () => {
  expect(machinePressure(IDLE)).toBeNull();
  expect(machinePressure({ ...IDLE, memoryPressureLevel: 4 })?.text).toBe("memory pressure, critical (swap 1.0 of 4.0 GB used)");
  expect(machinePressure({ ...IDLE, swapOutBytesPerSec: 20 * 1024 ** 2 })).toMatchObject({ kind: "swapping", text: "memory pressure: swapping 20 MB/s (swap 1.0 of 4.0 GB used)" });
  expect(machinePressure({ ...IDLE, swapUsedBytes: 3.8 * GB, swapOutBytesPerSec: 1024 ** 2 })?.kind).toBe("swap-full");
  expect(machinePressure({ ...IDLE, load1: 16 })).toEqual({ kind: "load", text: "machine overloaded (load 16 on 10 CPUs)" });
  expect(machinePressure({ ...IDLE, load1: 14 })).toBeNull();
  // Unreadable signals hold nothing.
  expect(machinePressure({ memoryPressureLevel: null, swapOutBytesPerSec: null, swapUsedBytes: null, swapTotalBytes: null, load1: 0, cpus: 10 })).toBeNull();
});

test("a full but idle swap holds nothing: macOS keeps swapped pages long after the pressure ended", () => {
  // The day after 2026-12-19: swap still 16.7 of 17.4 GB, but no pressure, no swap-outs, low load.
  expect(machinePressure({ ...INCIDENT, memoryPressureLevel: 1, swapOutBytesPerSec: 0, load1: 3 })).toBeNull();
  // A routine reading on a calm Mac (swap files sized to what is used).
  expect(machinePressure({ ...IDLE, swapUsedBytes: 2850 * 1024 ** 2, swapTotalBytes: 3 * GB })).toBeNull();
});

test("the machine's default follows its memory (one test run per 8 GB); the owner's setting overrides it", () => {
  expect(machineTestRunsDefault(24 * GB)).toBe(3);
  expect(machineTestRunsDefault(16 * GB)).toBe(2);
  expect(machineTestRunsDefault(8 * GB)).toBe(1);
  expect(machineTestRunsDefault(4 * GB)).toBe(1);
  expect(machineTestRunsDefault(128 * GB)).toBe(8);
  expect(parseMaxTestRuns(null, machineTestRunsDefault(16 * GB))).toBe(2);
  expect(parseMaxTestRuns("5", machineTestRunsDefault(16 * GB))).toBe(5);
  expect(parseMaxTestRuns("99", 2)).toBe(2);
  expect(parseMaxTestRuns(null)).toBe(MAX_TEST_RUNS_DEFAULT);
});

test("the readers parse macOS and Linux output", () => {
  expect(parseDarwinSwapUsage("total = 17408.00M  used = 16700.00M  free = 708.00M  (encrypted)")).toEqual({
    total: 17408 * 1024 ** 2,
    used: 16700 * 1024 ** 2,
  });
  expect(parseVmStat("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nSwapouts:                                  674699830.\n")).toEqual({
    pageSize: 16384,
    swapouts: 674699830,
  });
  expect(parseLinuxSwap("MemTotal: 100 kB\nSwapTotal:       2048 kB\nSwapFree:        1024 kB\n")).toEqual({ total: 2048 * 1024, used: 1024 * 1024 });
  expect(parseLinuxPsi("some avg10=12.50 avg60=3.00 avg300=1.00 total=1\nfull avg10=0.00")).toBe(2);
  expect(parseLinuxPsi("some avg10=0.10 avg60=0.00 avg300=0.00 total=1")).toBe(1);
});

test("the sampler turns swap-outs into a rate and calls back when the pressure comes and clears", async () => {
  let nowMs = 0;
  let swapOut = 0;
  const read = async (): Promise<RawReading> => ({ memoryPressureLevel: 1, swap: { used: GB, total: 4 * GB }, swapOutBytes: swapOut });
  const sampler = startMachineSampler({ intervalMs: 3_600_000, read, now: () => nowMs, loadavg: () => 1, cpus: 10 });
  let changes = 0;
  sampler.onChange(() => (changes += 1));
  try {
    await sampler.sample();
    expect(sampler.pressure()).toBeNull();
    nowMs += 10_000;
    swapOut += 10 * 50 * 1024 ** 2; // 50 MB/s over 10 s
    await sampler.sample();
    expect(sampler.pressure()?.kind).toBe("swapping");
    expect(changes).toBe(1);
    nowMs += 10_000;
    await sampler.sample();
    expect(sampler.pressure()).toBeNull();
    expect(changes).toBe(2);
  } finally {
    sampler.stop();
  }
});
