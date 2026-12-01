import { type ChildProcess, spawn } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { matches, processTable, signalProcs, type SuiteProc } from "../kanban/suite-pids.js";

/*
 * `dns-sd` children (Bonjour through macOS's own mDNSResponder, owner 2026-12-01). The daemon owns
 * every record: a registration publishes only the service's PTR/SRV/TXT under the Mac's own host
 * name (never A/AAAA or host records of ours, so this Mac's name can never conflict with itself),
 * and the daemon withdraws it, with a goodbye, the moment the registering `dns-sd` goes, however it
 * goes.
 *
 * What keeps a `dns-sd` from outliving the server, SIGKILL included (the device guards' pattern):
 * - it runs under a guard: `/bin/sh` in a session and process group of its own, `dns-sd` its child
 *   in that group, its stdout the guard's. The guard blocks on its stdin; at EOF (the server closed
 *   it, or the server died and the kernel closed it) it SIGTERMs `dns-sd`, waits up to
 *   `GRACE_TENTHS`, then SIGKILLs the whole group;
 * - the floor: `<dataDir>/remote-pids` records each guard with its process group and start time.
 *   The next server of the data dir ends any recorded group that still matches (SIGTERM, then
 *   SIGKILL after a grace). Only pids, groups and start times are stored, never a command line.
 */

export const REMOTE_PIDS_FILE = "remote-pids";
export const DNS_SD = "/usr/bin/dns-sd";
const SH = "/bin/sh";
const GUARD_ARGV0 = "aftermath-dns-sd-guard";
const FILE_MODE = 0o600;
const RECORD_VERSION = 1;
const LAUNCHD_PID = 1;
const SWEEP_TERM_GRACE_MS = 1_000;
/** Tenths of a second the guard gives `dns-sd` between SIGTERM and the group's SIGKILL. */
const GRACE_TENTHS = 10;
/** How long `release` waits for the guard before cancelling it. */
export const RELEASE_WAIT_MS = 2_000;

const GUARD = `"$@" </dev/null 2>/dev/null &
child=$!
trap '' TERM INT HUP
cat >/dev/null
kill -TERM "$child" 2>/dev/null
n=0
while kill -0 "$child" 2>/dev/null && [ "$n" -lt ${GRACE_TENTHS} ]; do sleep 0.1; n=$((n+1)); done
kill -KILL 0`;

const log = (line: string): void => console.error(`[remote] ${line}`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- the record

let file: string | null = null;
const live = new Map<number, SuiteProc>();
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

const write = (): Promise<void> => {
  if (file === null) return chain;
  const target = file;
  const body = JSON.stringify({ v: RECORD_VERSION, procs: [...live.values()] });
  chain = chain
    .then(() => writeFile(`${target}.tmp`, body, { mode: FILE_MODE }))
    .then(() => rename(`${target}.tmp`, target))
    .catch((error: unknown) => {
      if (failedLogged) return;
      failedLogged = true;
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "unknown";
      log(`${REMOTE_PIDS_FILE} record write failed (${code})`);
    });
  return chain;
};

/** At boot: ends the `dns-sd` guards a previous server of this data dir left (identity checked), then records afresh. */
export const openRemotePids = async (dataDir: string): Promise<void> => {
  file = join(dataDir, REMOTE_PIDS_FILE);
  let recorded: SuiteProc[] = [];
  try {
    const body = JSON.parse(await readFile(file, "utf8")) as { procs?: unknown };
    recorded = Array.isArray(body.procs) ? body.procs.filter(isProc) : [];
  } catch {
    recorded = [];
  }
  if (recorded.length > 0) {
    const table = await processTable();
    const found = table === null ? [] : recorded.filter((p) => matches(table, p));
    if (found.length > 0) {
      signalProcs(found, "SIGTERM");
      await sleep(SWEEP_TERM_GRACE_MS);
      const again = await processTable();
      if (again !== null) signalProcs(found.filter((p) => matches(again, p)), "SIGKILL");
      log(`dns-sd sweep ended ${found.length} recorded leftover(s)`);
    }
  }
  await write();
};

/** Records a guard by its pid, process group and start time (a guard leads its own group). */
const recordGuard = async (pid: number): Promise<void> => {
  const table = await processTable();
  const row = table?.get(pid);
  if (row === undefined) return;
  live.set(pid, { pid, pgid: row.pgid, startedAt: row.startedAt });
  await write();
};

const forgetGuard = (pid: number): void => {
  if (live.delete(pid)) void write();
};

// ---------------------------------------------------------------- guards

export interface DnsSd {
  readonly child: ChildProcess;
  /** Closes the guard's stdin and waits for it to end (cancelling it after `RELEASE_WAIT_MS`). */
  readonly release: () => Promise<void>;
}

/** Starts `dns-sd <args>` under a guard. Its stdout is `child.stdout`. */
export const startDnsSd = (args: ReadonlyArray<string>): DnsSd => {
  // `detached`: a session and process group of its own, so `kill 0` reaches only the guard and
  // `dns-sd`, and nothing that signals the server's group reaches them.
  const child = spawn(SH, ["-c", GUARD, GUARD_ARGV0, DNS_SD, ...args], {
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  child.stdin?.on("error", () => undefined);
  child.stdout?.on("error", () => undefined);
  const pid = child.pid;
  if (pid !== undefined) void recordGuard(pid);
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  void exited.then(() => {
    if (pid !== undefined) forgetGuard(pid);
  });
  return {
    child,
    release: async () => {
      if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end();
      const timer = sleep(RELEASE_WAIT_MS).then(() => "late" as const);
      if ((await Promise.race([exited.then(() => "done" as const), timer])) === "late" && pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // gone already
        }
        await exited;
      }
    },
  };
};
