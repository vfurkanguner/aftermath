/*
 * AFT-632 (2026-12-19): test slots follow what the machine can carry. That day this Mac (M4, 24 GB)
 * ran 5 Electron suites beside card agents, a VM and an Android emulator: load 29–36, swap 16.7 of
 * 17.4 GB used. Suites ran 5–10x slower than idle, some hung ("no output, no CPU") and were
 * retried, and cards queued 3+ hours. So:
 * - the test runs a machine allows by default come from its memory (`machineTestRunsDefault`: one
 *   per 8 GB, 24 GB → 3, the owner's rule); the owner's "Test runs at once" overrides it;
 * - before a new suite takes a slot, the machine is asked whether it can carry one more
 *   (`machinePressure`): under memory pressure, while it swaps (fast, or at all with its swap nearly
 *   full: a full swap alone is no pressure on macOS, whose swap files follow what is used), or with a
 *   load well above its CPUs it waits ("waiting: memory pressure"). A machine never waits with no
 *   suite running at all: the first one always goes (something else loads it, and a held board
 *   would only add queue time).
 * The reading is sampled in the background (`startMachineSampler`): a grant reads the last sample
 * and never blocks on a command.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { availableParallelism, loadavg, platform, totalmem } from "node:os";
import { MAX_TEST_RUNS_MAX, MAX_TEST_RUNS_MIN } from "@aftermath/contracts";

const GB = 1024 ** 3;

/** The memory one test run needs on top of the rest of the machine (an Electron suite, its app, its server). */
export const MEMORY_PER_TEST_RUN_BYTES = 8 * GB;

/** The test runs a machine allows while the owner has set none: one per 8 GB, within the setting's range. */
export const machineTestRunsDefault = (totalMemBytes: number): number => {
  const n = Number.isFinite(totalMemBytes) ? Math.floor(totalMemBytes / MEMORY_PER_TEST_RUN_BYTES) : MAX_TEST_RUNS_MIN;
  return Math.min(MAX_TEST_RUNS_MAX, Math.max(MAX_TEST_RUNS_MIN, n));
};

/** One reading of the machine. A field it could not read is null (that signal then holds nothing). */
export interface MachineSample {
  /** macOS `kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical); Linux PSI as 1 or 2. */
  readonly memoryPressureLevel: number | null;
  /** Bytes swapped out per second since the previous sample. */
  readonly swapOutBytesPerSec: number | null;
  readonly swapUsedBytes: number | null;
  readonly swapTotalBytes: number | null;
  /** The 1-minute load average. */
  readonly load1: number;
  readonly cpus: number;
}

/** Swapping out faster than this (sustained over a sample) means the machine is swapping now. */
export const SWAP_OUT_LIMIT_BYTES_PER_SEC = 4 * 1024 ** 2;
/** Swap this full (of at least `SWAP_FULL_MIN_TOTAL_BYTES`) holds new suites while the machine still swaps out. */
export const SWAP_FULL_SHARE = 0.9;
export const SWAP_FULL_MIN_TOTAL_BYTES = GB;
/** A 1-minute load above this many times the CPUs holds new suites. */
export const LOAD_PER_CPU_LIMIT = 1.5;

export type MachinePressureKind = "memory-pressure" | "swapping" | "swap-full" | "load";

/** Why the machine cannot take one more suite now. */
export interface MachinePressure {
  readonly kind: MachinePressureKind;
  /** In words: "memory pressure (swap 16.7 of 17.4 GB used)". */
  readonly text: string;
}

const gb = (bytes: number): string => (bytes / GB).toFixed(1);

/** Why a sample holds new suites (the first signal that does, in this order), or null: it can take one. */
export const machinePressure = (s: MachineSample): MachinePressure | null => {
  const swap =
    s.swapUsedBytes !== null && s.swapTotalBytes !== null && s.swapTotalBytes > 0
      ? ` (swap ${gb(s.swapUsedBytes)} of ${gb(s.swapTotalBytes)} GB used)`
      : "";
  if (s.memoryPressureLevel !== null && s.memoryPressureLevel >= 2) {
    return { kind: "memory-pressure", text: `memory pressure${s.memoryPressureLevel >= 4 ? ", critical" : ""}${swap}` };
  }
  if (s.swapOutBytesPerSec !== null && s.swapOutBytesPerSec > SWAP_OUT_LIMIT_BYTES_PER_SEC) {
    return { kind: "swapping", text: `memory pressure: swapping ${(s.swapOutBytesPerSec / 1024 ** 2).toFixed(0)} MB/s${swap}` };
  }
  // A full swap alone is no pressure: macOS sizes its swap files to what is used, and swapped-out
  // pages stay there long after the pressure ended (review of AFT-632). Only while it still swaps out.
  if (
    s.swapOutBytesPerSec !== null &&
    s.swapOutBytesPerSec > 0 &&
    s.swapUsedBytes !== null &&
    s.swapTotalBytes !== null &&
    s.swapTotalBytes >= SWAP_FULL_MIN_TOTAL_BYTES &&
    s.swapUsedBytes >= s.swapTotalBytes * SWAP_FULL_SHARE
  ) {
    return { kind: "swap-full", text: `memory pressure${swap}` };
  }
  if (s.cpus > 0 && s.load1 > s.cpus * LOAD_PER_CPU_LIMIT) {
    return { kind: "load", text: `machine overloaded (load ${s.load1.toFixed(0)} on ${s.cpus} CPUs)` };
  }
  return null;
};

/**
 * Whether one more suite may take a test slot: always while none holds one (the first always goes),
 * else only when the machine shows no pressure. Returns the pressure that holds it, or null.
 */
export const pressureHolds = (held: number, pressure: MachinePressure | null): MachinePressure | null =>
  held >= 1 ? pressure : null;

/** The engine's view of the machine: the last sample's pressure, and a call when it clears or comes. */
export interface MachineLoad {
  readonly pressure: () => MachinePressure | null;
  /** `fn` runs whenever the pressure's kind changes (null included); returns the unsubscribe. */
  readonly onChange: (fn: () => void) => () => void;
  /** Optional demand-driven toggle: pauses background polling while zero test suites hold a slot. */
  readonly setActive?: (active: boolean) => void;
}

/** A machine that never holds (tests, e2e, an unreadable platform). */
export const NO_MACHINE_LOAD: MachineLoad = { pressure: () => null, onChange: () => () => {} };

// ---------------------------------------------------------------- reading (darwin, linux)

const run = (cmd: string, args: ReadonlyArray<string>): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: 5_000 }, (err, stdout) => resolve(err ? null : stdout));
  });

/** `vm.swapusage`: "total = 17408.00M  used = 16700.00M  free = 708.00M  (encrypted)". */
export const parseDarwinSwapUsage = (out: string): { used: number; total: number } | null => {
  const unit = (n: string, u: string) => Number(n) * ({ K: 1024, M: 1024 ** 2, G: GB } as Record<string, number>)[u]!;
  const total = /total\s*=\s*([\d.]+)([KMG])/.exec(out);
  const used = /used\s*=\s*([\d.]+)([KMG])/.exec(out);
  if (total === null || used === null) return null;
  return { total: unit(total[1]!, total[2]!), used: unit(used[1]!, used[2]!) };
};

/** `vm_stat`: the page size and the cumulative "Swapouts" count. */
export const parseVmStat = (out: string): { pageSize: number; swapouts: number } | null => {
  const page = /page size of (\d+) bytes/.exec(out);
  const swapouts = /Swapouts:\s+(\d+)/.exec(out);
  if (page === null || swapouts === null) return null;
  return { pageSize: Number(page[1]), swapouts: Number(swapouts[1]) };
};

/** `/proc/meminfo` swap, and `/proc/vmstat` "pswpout" (4 KiB pages). */
export const parseLinuxSwap = (meminfo: string): { used: number; total: number } | null => {
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo);
    return m === null ? null : Number(m[1]) * 1024;
  };
  const total = kb("SwapTotal");
  const free = kb("SwapFree");
  return total === null || free === null ? null : { total, used: total - free };
};

/** `/proc/pressure/memory` "some avg10=…": 2 (warn) at 10% stalled, 4 (critical) at 40%. */
export const parseLinuxPsi = (out: string): number | null => {
  const m = /^some avg10=([\d.]+)/m.exec(out);
  if (m === null) return null;
  const avg = Number(m[1]);
  return avg >= 40 ? 4 : avg >= 10 ? 2 : 1;
};

export interface RawReading {
  readonly memoryPressureLevel: number | null;
  readonly swap: { used: number; total: number } | null;
  /** Cumulative bytes swapped out. */
  readonly swapOutBytes: number | null;
}

const readDarwin = async (): Promise<RawReading> => {
  // Combine both sysctl queries into one process spawn instead of two.
  const [sys, vm] = await Promise.all([
    run("/usr/sbin/sysctl", ["kern.memorystatus_vm_pressure_level", "vm.swapusage"]),
    run("/usr/bin/vm_stat", []),
  ]);
  let lv = Number.NaN;
  let swap: { used: number; total: number } | null = null;
  if (sys !== null) {
    for (const line of sys.split("\n")) {
      if (line.startsWith("kern.memorystatus_vm_pressure_level:")) {
        lv = Number(line.slice("kern.memorystatus_vm_pressure_level:".length).trim());
      } else if (line.startsWith("vm.swapusage:")) {
        swap = parseDarwinSwapUsage(line.slice("vm.swapusage:".length).trim());
      }
    }
  }
  const stat = vm === null ? null : parseVmStat(vm);
  return {
    memoryPressureLevel: Number.isFinite(lv) ? lv : null,
    swap,
    swapOutBytes: stat === null ? null : stat.swapouts * stat.pageSize,
  };
};

const readText = (path: string) => readFile(path, "utf8").catch(() => null);

const readLinux = async (): Promise<RawReading> => {
  const [meminfo, vmstat, psi] = await Promise.all([readText("/proc/meminfo"), readText("/proc/vmstat"), readText("/proc/pressure/memory")]);
  const pswpout = vmstat === null ? null : /^pswpout (\d+)/m.exec(vmstat);
  return {
    memoryPressureLevel: psi === null ? null : parseLinuxPsi(psi),
    swap: meminfo === null ? null : parseLinuxSwap(meminfo),
    swapOutBytes: pswpout === null ? null : Number(pswpout[1]) * 4096,
  };
};

const readRaw = (): Promise<RawReading> =>
  platform() === "darwin"
    ? readDarwin()
    : platform() === "linux"
      ? readLinux()
      : Promise.resolve({ memoryPressureLevel: null, swap: null, swapOutBytes: null });

/**
 * The machine's pressure from one reading, for a caller with no sampler of its own. Swapping shows
 * only between two readings, so this one goes by the memory pressure level and the load.
 */
export const readMachinePressure = async (): Promise<MachinePressure | null> => {
  const raw = await readRaw().catch((): RawReading => ({ memoryPressureLevel: null, swap: null, swapOutBytes: null }));
  return machinePressure({
    memoryPressureLevel: raw.memoryPressureLevel,
    swapOutBytesPerSec: null,
    swapUsedBytes: raw.swap?.used ?? null,
    swapTotalBytes: raw.swap?.total ?? null,
    load1: loadavg()[0] ?? 0,
    cpus: availableParallelism(),
  });
};

/** How often the machine is read. */
export const MACHINE_SAMPLE_MS = 10_000;

/**
 * Reads the machine every `intervalMs` in the background. `read` (tests) replaces the real reading;
 * the swap-out rate is the cumulative count's change over the interval. `stop` ends it.
 */
export const startMachineSampler = (opts?: {
  readonly intervalMs?: number;
  readonly read?: () => Promise<RawReading>;
  readonly now?: () => number;
  readonly loadavg?: () => number;
  readonly cpus?: number;
  /** When true, polling stays paused (0 spawns/hr) until `setActive(true)` is called. */
  readonly demandDriven?: boolean;
}): MachineLoad & { readonly stop: () => void; readonly sample: () => Promise<void> } => {
  const read = opts?.read ?? readRaw;
  const now = opts?.now ?? Date.now;
  const load1 = opts?.loadavg ?? (() => loadavg()[0] ?? 0);
  const cpus = opts?.cpus ?? availableParallelism();
  const intervalMs = opts?.intervalMs ?? MACHINE_SAMPLE_MS;
  let current: MachinePressure | null = null;
  let last: { atMs: number; swapOutBytes: number } | null = null;
  let generation = 0;
  let stopped = false;
  const listeners = new Set<() => void>();
  const sample = async () => {
    const gen = generation;
    const raw = await read().catch((): RawReading => ({ memoryPressureLevel: null, swap: null, swapOutBytes: null }));
    if (stopped || gen !== generation) return;
    const atMs = now();
    let rate: number | null = null;
    if (raw.swapOutBytes !== null) {
      if (last !== null && atMs > last.atMs) rate = Math.max(0, ((raw.swapOutBytes - last.swapOutBytes) * 1000) / (atMs - last.atMs));
      last = { atMs, swapOutBytes: raw.swapOutBytes };
    }
    const next = machinePressure({
      memoryPressureLevel: raw.memoryPressureLevel,
      swapOutBytesPerSec: rate,
      swapUsedBytes: raw.swap?.used ?? null,
      swapTotalBytes: raw.swap?.total ?? null,
      load1: load1(),
      cpus,
    });
    const changed = (next?.kind ?? null) !== (current?.kind ?? null);
    current = next;
    if (changed) for (const fn of listeners) fn();
  };
  let busy = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const triggerSample = () => {
    if (busy || stopped) return;
    busy = true;
    void sample().finally(() => {
      busy = false;
    });
  };
  const startTimer = () => {
    if (stopped || timer !== null) return;
    timer = setInterval(triggerSample, intervalMs);
    timer.unref?.();
    triggerSample();
  };
  const stopTimer = () => {
    generation += 1;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    // Clear baseline so swap-out rate is never distorted across an idle gap.
    last = null;
    if (current !== null) {
      current = null;
      for (const fn of listeners) fn();
    }
  };
  if (opts?.demandDriven !== true) startTimer();
  return {
    pressure: () => current,
    onChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setActive: (active) => {
      if (stopped) return;
      if (active) startTimer();
      else if (opts?.demandDriven === true) stopTimer();
    },
    stop: () => {
      stopped = true;
      stopTimer();
    },
    sample,
  };
};

/** This machine's memory (`os.totalmem`). */
export const machineMemoryBytes = (): number => totalmem();
