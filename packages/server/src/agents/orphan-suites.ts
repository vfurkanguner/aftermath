import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

/*
 * Hotfix (2026-12-09): the board-test harness's own unit tests start fake e2e suites
 * (`<tmp>/whole-suite-XXXXXX/suite.cjs --output …`) in their own process group. A test worker that
 * died (a merge check's timeout, a SIGKILLed vitest) left them running for days, waiting for a go
 * file in a temp dir already deleted: 32 of them put the Mac's load at ~440.
 *
 * The fixtures now exit on their own, and the tests kill their groups; this periodic sweep is the
 * floor. It kills a process only when ALL of these hold:
 * - it is orphaned (its parent is launchd, ppid 1),
 * - its command line is `<node> <dir>/whole-suite-XXXXXX/suite.cjs --output …` (the fixture's
 *   exact shape, nothing else),
 * - it started more than `ORPHAN_MIN_AGE_MS` ago,
 * - its `whole-suite-XXXXXX` dir no longer exists.
 * Only that pid is signalled (never its group): no other process is ever touched.
 */

const PS = "/bin/ps";
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;
const LAUNCHD_PID = 1;
/** A fake suite younger than this is left alone, whatever it looks like. */
export const ORPHAN_MIN_AGE_MS = 10 * 60_000;
/** How often the server looks. */
export const ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;

/** `<node> <dir>/whole-suite-XXXXXX/suite.cjs --output <dir>`; group 1 is the temp dir. */
const FAKE_SUITE = /^\S*node\S*\s+(\/\S*\/whole-suite-[A-Za-z0-9]{6})\/suite\.cjs\s+--output\s/;

export interface CommandRow {
  readonly pid: number;
  readonly ppid: number;
  readonly startedAt: number;
  readonly command: string;
}

/** `pid ppid lstart(5 fields) command`, `LC_ALL=C`. */
const ROW = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/;

export const parseCommandRows = (stdout: string): CommandRow[] => {
  const rows: CommandRow[] = [];
  for (const line of stdout.split("\n")) {
    const m = ROW.exec(line);
    if (m === null) continue;
    const startedAt = Date.parse(m[3] ?? "");
    if (!Number.isFinite(startedAt)) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), startedAt, command: m[4] ?? "" });
  }
  return rows;
};

/** The rows that are leaked fake suites (see the rules above). */
export const orphanFakeSuites = (
  rows: ReadonlyArray<CommandRow>,
  now: number,
  dirExists: (dir: string) => boolean = existsSync,
): CommandRow[] =>
  rows.filter((r) => {
    if (r.ppid !== LAUNCHD_PID || r.pid <= LAUNCHD_PID || r.pid === process.pid) return false;
    if (now - r.startedAt < ORPHAN_MIN_AGE_MS) return false;
    const m = FAKE_SUITE.exec(r.command);
    return m !== null && !dirExists(m[1] as string);
  });

const commandTable = (): Promise<CommandRow[] | null> =>
  new Promise((resolve) => {
    try {
      execFile(
        PS,
        ["-axww", "-o", "pid=,ppid=,lstart=,command="],
        { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, env: { ...process.env, LC_ALL: "C" } },
        (error, stdout) => resolve(error === null ? parseCommandRows(String(stdout)) : null),
      );
    } catch {
      resolve(null);
    }
  });

const log = (line: string): void => console.error(`[server] ${line}`);

/** One sweep: SIGKILLs every leaked fake suite; resolves the count killed. */
export const sweepOrphanSuites = async (): Promise<number> => {
  const rows = await commandTable();
  if (rows === null) return 0;
  let killed = 0;
  for (const r of orphanFakeSuites(rows, Date.now())) {
    try {
      process.kill(r.pid, "SIGKILL");
      killed += 1;
    } catch {
      // Gone already.
    }
  }
  if (killed > 0) log(`orphan suite sweep killed ${killed} leaked fake suite process(es)`);
  return killed;
};

let timer: NodeJS.Timeout | null = null;

/** Sweeps now and every `ORPHAN_SWEEP_INTERVAL_MS`; never keeps the server alive. Idempotent. */
export const startOrphanSuiteSweep = (): void => {
  if (timer !== null || process.platform === "win32") return;
  const run = () => void sweepOrphanSuites().catch(() => undefined);
  timer = setInterval(run, ORPHAN_SWEEP_INTERVAL_MS);
  timer.unref();
  run();
};
