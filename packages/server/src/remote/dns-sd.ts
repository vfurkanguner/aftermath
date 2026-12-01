import { type ChildProcess, spawn } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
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
 *   in that group, its stdout the guard's. At its stdin's EOF (the server closed it, or the server
 *   died and the kernel closed it) it SIGKILLs the whole group at once; when `dns-sd` exits on its
 *   own, the guard ends too, so the loss is seen. No grace
 *   is needed: the daemon withdraws a registration, with its goodbye, the moment the registering
 *   client's connection to it closes, however that client ends (a SIGTERM grace measured 1.2 s and
 *   broke the 1 s sign-out budget);
 * - the floor: `<dataDir>/remote-pids` records each guard and its `dns-sd` (the guard reports the
 *   child's pid on fd 3) with process group and start time. The next server of the data dir ends any
 *   recorded one that still matches (a guard's whole group, else the pid; SIGTERM, then SIGKILL after
 *   a grace), so a `dns-sd` whose guard alone was killed is ended too. Only pids, groups and start
 *   times are stored, never a command line.
 */

export const REMOTE_PIDS_FILE = "remote-pids";
export const DNS_SD = "/usr/bin/dns-sd";
/** E2E only (`AFTERMATH_TEST_DNS_SD`, dev profile): a stand-in for `dns-sd`, read at every start. */
let dnsSdBinary = DNS_SD;
export const setDnsSdBinary = (path: string | undefined): void => {
  dnsSdBinary = path ?? DNS_SD;
};
const SH = "/bin/sh";
const GUARD_ARGV0 = "aftermath-dns-sd-guard";
const FILE_MODE = 0o600;
const RECORD_VERSION = 1;
const LAUNCHD_PID = 1;
const SWEEP_TERM_GRACE_MS = 1_000;
/** How long `release` waits for the guard before cancelling it. */
export const RELEASE_WAIT_MS = 2_000;

/**
 * One line (no newline in the guard's argv, so `ps` shows each process on one row). The guard ends
 * its whole group when either side goes: a background reader of the guard's stdin (saved on fd 4,
 * since a background list's own stdin is /dev/null) kills it at EOF, and the guard itself kills it
 * when `dns-sd` exits on its own (the daemon restarted, say), so the server sees the loss.
 */
const GUARD = [
  `"$@" </dev/null 2>/dev/null 3>&- & child=$!`,
  `echo "$child" >&3`,
  `exec 3>&-`,
  `trap '' TERM INT HUP`,
  `exec 4<&0`,
  `( cat <&4 >/dev/null; kill -KILL 0 ) & exec 4<&-`,
  `wait "$child"`,
  `kill -KILL 0`,
].join("; ");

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

/** Records processes by pid, process group and start time (a guard leads its own group). */
const recordProcs = async (pids: ReadonlyArray<number>): Promise<void> => {
  const table = await processTable();
  let grew = false;
  for (const pid of pids) {
    const row = table?.get(pid);
    if (row === undefined) continue;
    live.set(pid, { pid, pgid: row.pgid, startedAt: row.startedAt });
    grew = true;
  }
  if (grew) await write();
};

const forgetProcs = (pids: ReadonlyArray<number>): void => {
  let shrank = false;
  for (const pid of pids) shrank = live.delete(pid) || shrank;
  if (shrank) void write();
};

// ---------------------------------------------------------------- guards

export interface DnsSd {
  readonly child: ChildProcess;
  /** Resolves when the guard (and so `dns-sd`) has ended, for whatever reason. */
  readonly exited: Promise<void>;
  /** Closes the guard's stdin and waits for it to end (cancelling it after `RELEASE_WAIT_MS`). */
  readonly release: () => Promise<void>;
}

/** Starts `dns-sd <args>` under a guard. Its stdout is `child.stdout`. */
export const startDnsSd = (args: ReadonlyArray<string>): DnsSd => {
  // `detached`: a session and process group of its own, so `kill 0` reaches only the guard and
  // `dns-sd`, and nothing that signals the server's group reaches them.
  const child = spawn(SH, ["-c", GUARD, GUARD_ARGV0, dnsSdBinary, ...args], {
    detached: true,
    stdio: ["pipe", "pipe", "ignore", "pipe"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  child.stdin?.on("error", () => undefined);
  child.stdout?.on("error", () => undefined);
  const pid = child.pid;
  let dnsSdPid: number | undefined;
  if (pid !== undefined) void recordProcs([pid]);
  // fd 3: the guard's report of the `dns-sd` child's pid, recorded as well.
  const report = child.stdio[3] as Readable | null | undefined;
  report?.on("error", () => undefined);
  report?.once("data", (chunk: Buffer) => {
    const n = Number(chunk.toString("utf8").trim().split("\n")[0]);
    if (Number.isSafeInteger(n) && n > LAUNCHD_PID) {
      dnsSdPid = n;
      void recordProcs([n]);
    }
  });
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  void exited.then(async () => {
    // A guard killed from outside leaves its stdin reader in its group: end the group. Its id is
    // the guard's pid, which cannot be reused while any member of the group is alive.
    if (pid !== undefined) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // the group is already empty
      }
    }
    // The guard ends its group on the way out; a guard killed from outside does not, so a `dns-sd`
    // that is still the recorded process is ended here (identity checked) before it is forgotten.
    const recorded = dnsSdPid === undefined ? undefined : live.get(dnsSdPid);
    if (recorded !== undefined) {
      const table = await processTable();
      if (table !== null && matches(table, recorded)) signalProcs([recorded], "SIGKILL");
    }
    forgetProcs([pid, dnsSdPid].filter((p): p is number => p !== undefined));
  });
  return {
    child,
    exited,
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
