import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * `<dataDir>/suite-pids`: every process of a running e2e suite (and of the app Aftermath started
 * for it) that the suite runner has seen, with its process group and its start time (`ps lstart`).
 * Review I1 and I3.
 *
 * - Identity: a pid is ours only while `ps` shows it with the recorded group AND the recorded start
 *   time. A reused pid number never matches, so nothing foreign is signalled. A group is signalled
 *   as a whole only when its leader (pid == pgid) is such a match.
 * - Floor: a server that is SIGKILLed (or dies with the desktop) runs no JS. The next server of
 *   this data dir sweeps the record at boot: SIGTERM to each matching group (or pid), SIGKILL to
 *   what still matches after `SWEEP_TERM_GRACE_MS`.
 * - Quit: the desktop gives the server 2 s. On SIGTERM/SIGINT, the desktop's port closing, and any
 *   JS exit, every live recorded group is SIGKILLed at once (synchronously), so nothing waits for
 *   the runner's own SIGTERM grace.
 *
 * Only pids, groups and start times are stored: never a command line or output.
 */

export const SUITE_PIDS_FILE = "suite-pids";
const FILE_MODE = 0o600;
const RECORD_VERSION = 1;
const LAUNCHD_PID = 1;
const PS = "/bin/ps";
const PS_TIMEOUT_MS = 5_000;
/** Every process of the machine fits (a few thousand rows of ~60 bytes). */
const PS_MAX_BUFFER = 8 * 1024 * 1024;
/** A `ps` that fails (maxproc pressure, say) is asked again this many times. */
const PS_ATTEMPTS = 3;
const PS_RETRY_MS = 200;
const SWEEP_TERM_GRACE_MS = 1_000;
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

const log = (line: string): void => console.error(`[server] ${line}`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One process as `ps` showed it. `startedAt`: epoch ms of `lstart` (one-second resolution).
 * `cpuMs`: the CPU time it used so far (`ps time`, user + system); absent when `ps` gave none.
 */
export interface ProcRow {
  readonly ppid: number;
  readonly pgid: number;
  readonly startedAt: number;
  readonly cpuMs?: number;
}

/** A recorded suite process. */
export interface SuiteProc {
  readonly pid: number;
  readonly pgid: number;
  readonly startedAt: number;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/;

/**
 * `ps time` as ms: macOS `M:SS.cc` (minutes may pass 59), procps `[DD-]HH:MM:SS`. Null: unreadable.
 */
export const psCpuMs = (text: string): number | null => {
  const m = /^(?:(\d+)-)?((?:\d+:)*\d+(?:\.\d+)?)$/.exec(text);
  if (m === null) return null;
  const days = m[1] === undefined ? 0 : Number(m[1]);
  let seconds = 0;
  for (const part of (m[2] ?? "").split(":")) seconds = seconds * 60 + Number(part);
  const ms = Math.round((days * 86_400 + seconds) * 1_000);
  return Number.isFinite(ms) ? ms : null;
};

/** `ps -o pid=,ppid=,pgid=,time=,lstart=` output (`LC_ALL=C`) as a process table. */
export const parsePsTable = (stdout: string): Map<number, ProcRow> => {
  const table = new Map<number, ProcRow>();
  for (const line of stdout.split("\n")) {
    const match = ROW.exec(line);
    if (match === null) continue;
    const startedAt = Date.parse(match[5] ?? "");
    if (!Number.isFinite(startedAt)) continue;
    const cpuMs = psCpuMs(match[4] ?? "");
    table.set(Number(match[1]), {
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      startedAt,
      ...(cpuMs === null ? {} : { cpuMs }),
    });
  }
  return table;
};

const psOnce = (): Promise<Map<number, ProcRow> | null> =>
  new Promise((resolve) => {
    // A spawn refused outright (`EPERM` is thrown, not passed to the callback) is a failed `ps`
    // too (review M3), never an unhandled rejection of the scan.
    try {
      psSpawn(resolve);
    } catch {
      resolve(null);
    }
  });

const psSpawn = (resolve: (table: Map<number, ProcRow> | null) => void) => {
    execFile(
      PS,
      ["-axo", "pid=,ppid=,pgid=,time=,lstart="],
      // A fixed locale so `lstart` parses ("Mon Nov 30 05:05:53 2026", local time).
      { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => {
        if (error !== null) return resolve(null);
        resolve(parsePsTable(String(stdout)));
      },
    );
};

/** Every process (`pid → ppid, pgid, start time`), or null when `ps` keeps failing (review M3). */
export const processTable = async (): Promise<Map<number, ProcRow> | null> => {
  for (let attempt = 1; attempt <= PS_ATTEMPTS; attempt += 1) {
    const table = await psOnce();
    if (table !== null) return table;
    if (attempt < PS_ATTEMPTS) await sleep(PS_RETRY_MS);
  }
  return null;
};

/** Whether `proc` is still the recorded process (same group, same start time). */
export const matches = (table: ReadonlyMap<number, ProcRow>, proc: SuiteProc): boolean => {
  const row = table.get(proc.pid);
  return row !== undefined && row.pgid === proc.pgid && row.startedAt === proc.startedAt;
};

const signal = (target: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(target, sig);
  } catch {
    // Gone already.
  }
};

/**
 * Signals `procs`: each group whose leader is among them as a whole, every other one by pid.
 * The caller has checked identity (or, at shutdown, holds a scan at most `SCAN_MS` old).
 */
export const signalProcs = (procs: ReadonlyArray<SuiteProc>, sig: NodeJS.Signals): void => {
  const leaders = new Set(procs.filter((p) => p.pid === p.pgid && p.pgid > LAUNCHD_PID).map((p) => p.pgid));
  for (const pgid of leaders) signal(-pgid, sig);
  for (const p of procs) if (p.pid > LAUNCHD_PID && p.pid !== process.pid) signal(p.pid, sig);
};

// ---------------------------------------------------------------- the record

const live = new Map<number, SuiteProc>();
let file: string | null = null;
let chain: Promise<void> = Promise.resolve();
let failedLogged = false;

const isProc = (v: unknown): v is SuiteProc =>
  typeof v === "object" &&
  v !== null &&
  Number.isSafeInteger((v as SuiteProc).pid) &&
  (v as SuiteProc).pid > LAUNCHD_PID &&
  Number.isSafeInteger((v as SuiteProc).pgid) &&
  (v as SuiteProc).pgid > LAUNCHD_PID &&
  Number.isFinite((v as SuiteProc).startedAt);

const parse = (text: string): SuiteProc[] => {
  try {
    const body = JSON.parse(text) as { procs?: unknown };
    return Array.isArray(body.procs) ? body.procs.filter(isProc) : [];
  } catch {
    return [];
  }
};

const write = (): Promise<void> => {
  if (file === null) return chain;
  const target = file;
  const tmp = `${target}.tmp`;
  const body = JSON.stringify({ v: RECORD_VERSION, procs: [...live.values()] });
  // Atomic: a crash mid-write leaves the previous file, never a torn one.
  chain = chain
    .then(() => writeFile(tmp, body, { mode: FILE_MODE }))
    .then(() => rename(tmp, target))
    .catch((error: unknown) => {
      if (failedLogged) return;
      failedLogged = true;
      const code =
        typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "unknown";
      log(`${SUITE_PIDS_FILE} record write failed (${code})`);
    });
  return chain;
};

/** Records processes a scan found (written in the background, in order). */
export const recordProcs = (procs: ReadonlyArray<SuiteProc>): void => {
  let grew = false;
  for (const p of procs) {
    if (live.has(p.pid)) continue;
    live.set(p.pid, p);
    grew = true;
  }
  if (grew) void write();
};

/** Forgets processes confirmed gone (or no longer the recorded ones). */
export const forgetProcs = (pids: ReadonlyArray<number>): void => {
  let shrank = false;
  for (const pid of pids) shrank = live.delete(pid) || shrank;
  if (shrank) void write();
};

/** SIGKILLs every live recorded suite process now (shutdown: no grace, no `ps`). */
export const killSuitesNow = (): void => {
  if (live.size === 0) return;
  signalProcs([...live.values()], "SIGKILL");
};

/** Electron's utilityProcess adds `parentPort` (an EventEmitter) to `process`; plain Node has none. */
interface ClosablePort {
  once(event: "close", listener: () => void): unknown;
}

let opened = false;

/**
 * At boot, before any test run: sweeps what a previous server of this data dir left (identity
 * checked), clears the record, and arms the shutdown kills. Idempotent per process.
 */
export const openSuitePids = async (dataDir: string): Promise<void> => {
  if (opened) return;
  opened = true;
  file = join(dataDir, SUITE_PIDS_FILE);
  const recorded = parse(await readFile(file, "utf8").catch(() => ""));
  if (recorded.length > 0) {
    const table = await processTable();
    const found = table === null ? [] : recorded.filter((p) => matches(table, p));
    if (found.length > 0) {
      signalProcs(found, "SIGTERM");
      await sleep(SWEEP_TERM_GRACE_MS);
      const again = await processTable();
      if (again !== null) signalProcs(found.filter((p) => matches(again, p)), "SIGKILL");
      log(`suite sweep ended ${found.length} recorded leftover(s)`);
    }
  }
  await write();
  for (const sig of SHUTDOWN_SIGNALS) process.once(sig, killSuitesNow);
  process.once("exit", killSuitesNow);
  const port = (process as NodeJS.Process & { parentPort?: Partial<ClosablePort> }).parentPort;
  if (typeof port?.once === "function") port.once("close", killSuitesNow);
};
