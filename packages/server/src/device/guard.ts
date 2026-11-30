import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { matches, processTable, signalProcs, type SuiteProc } from "../kanban/suite-pids.js";

/*
 * What keeps device processes from outliving the server (plan Review Focus 2).
 *
 * A server that is SIGKILLed, or dies with the desktop, runs no JS. So every process the device
 * service starts ends on its own when the server's end of a pipe closes, which the kernel does
 * for a dead process:
 * - the iOS helper exits on its stdin EOF (Task 1: a 0.5 s hard exit);
 * - an emulator runs under a guard: `/bin/sh` in a session and process group of its own, with the
 *   emulator (and its netsimd) as its children in that group. The guard blocks on its stdin; at EOF
 *   it SIGTERMs the emulator, gives it `EMULATOR_GRACE` to exit, then SIGKILLs the whole group;
 * - a simulator the server booted gets a guard too, which at EOF runs `simctl shutdown` for it.
 * A graceful stop (and `CloseDevice` of an emulator's last use) is the same path: the server
 * closes the guard's stdin. A guard is never signalled to make it act; SIGKILL cancels it.
 *
 * The floor, as for suite runs (`suite-pids.ts`): `<dataDir>/device-pids` records each helper,
 * guard and emulator with its process group and start time. The next server of the data dir ends
 * what still matches (a guard's whole group, else the pid): SIGTERM, then SIGKILL after a grace.
 * Only pids, groups and start times are stored, never a command line or a token.
 */

export const DEVICE_PIDS_FILE = "device-pids";
const FILE_MODE = 0o600;
const RECORD_VERSION = 1;
const PS = "/bin/ps";
const PS_TIMEOUT_MS = 5_000;
const SWEEP_TERM_GRACE_MS = 1_000;
/** Tenths of a second the guard waits between SIGTERM and SIGKILL of an emulator. */
const EMULATOR_GRACE_TENTHS = 50;
const SH = "/bin/sh";
const GUARD_ARGV0 = "aftermath-device-guard";

/**
 * `$@` is the emulator command. It runs in the background with no stdio of ours; its pid is the
 * guard's first stdout line. Then the guard ignores the polite signals, waits for EOF, and ends
 * the group. `kill -KILL 0` also ends the guard itself.
 */
const EMULATOR_GUARD = `"$@" </dev/null >/dev/null 2>&1 &
child=$!
echo "$child"
trap '' TERM INT HUP
cat >/dev/null
kill -TERM "$child" 2>/dev/null
n=0
while kill -0 "$child" 2>/dev/null && [ "$n" -lt ${EMULATOR_GRACE_TENTHS} ]; do sleep 0.1; n=$((n+1)); done
kill -KILL 0`;

/** `$@` is the `simctl … shutdown <udid>` command, run once the server's end closes. */
const SHUTDOWN_GUARD = `trap '' TERM INT HUP
cat >/dev/null
exec "$@" >/dev/null 2>&1`;

const log = (line: string): void => console.error(`[server] ${line}`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `pid`'s process group and start time, as `suite-pids` identifies a process. */
export const identify = (pid: number): Promise<SuiteProc | null> =>
  new Promise((resolve) => {
    execFile(
      PS,
      ["-o", "pgid=,lstart=", "-p", String(pid)],
      { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
      (_error, stdout) => {
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(String(stdout).trim());
        const startedAt = m === null ? Number.NaN : Date.parse(m[2] ?? "");
        resolve(m === null || !Number.isFinite(startedAt) ? null : { pid, pgid: Number(m[1]), startedAt });
      },
    );
  });

/** What `ps` says about a pid: the process, positively gone, or no answer (`ps` failed or timed out). */
export type Identity =
  | { readonly kind: "proc"; readonly proc: SuiteProc }
  | { readonly kind: "gone" }
  | { readonly kind: "unknown" };

/**
 * E2E only (`AFTERMATH_TEST_PS_FAIL_FILE`, dev profile): while this file exists, every
 * `identifyChecked` answers `unknown`, as a `ps` that times out under load does.
 */
let psFailFile: string | undefined;
export const setPsFailFile = (path: string | undefined): void => {
  psFailFile = path;
};

/**
 * Like `identify`, but tells "gone" (`ps -p` ran and printed nothing for the pid) from "no
 * answer" (`ps` could not run, was killed by its timeout, or printed something unreadable).
 */
export const identifyChecked = (pid: number): Promise<Identity> =>
  new Promise((resolve) => {
    if (psFailFile !== undefined && existsSync(psFailFile)) return resolve({ kind: "unknown" });
    execFile(
      PS,
      ["-o", "pgid=,lstart=", "-p", String(pid)],
      { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => {
        const text = String(stdout).trim();
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(text);
        const startedAt = m === null ? Number.NaN : Date.parse(m[2] ?? "");
        if (m !== null && Number.isFinite(startedAt)) return resolve({ kind: "proc", proc: { pid, pgid: Number(m[1]), startedAt } });
        // `ps -p` exits 1 with no output when the pid does not exist; anything else is no answer.
        const exitedOne = error !== null && (error as { code?: unknown }).code === 1 && !(error as { killed?: boolean }).killed;
        resolve(exitedOne && text === "" ? { kind: "gone" } : { kind: "unknown" });
      },
    );
  });

// ---------------------------------------------------------------- the record

export interface DevicePidRecord {
  readonly add: (proc: SuiteProc) => void;
  readonly remove: (pid: number) => void;
  readonly flush: () => Promise<void>;
}

const isProc = (v: unknown): v is SuiteProc =>
  typeof v === "object" &&
  v !== null &&
  Number.isSafeInteger((v as SuiteProc).pid) &&
  (v as SuiteProc).pid > 1 &&
  Number.isSafeInteger((v as SuiteProc).pgid) &&
  (v as SuiteProc).pgid > 1 &&
  Number.isFinite((v as SuiteProc).startedAt);

/** At boot: ends what a previous server of this data dir left (identity checked), then records afresh. */
export const openDevicePids = async (dataDir: string): Promise<DevicePidRecord> => {
  const file = join(dataDir, DEVICE_PIDS_FILE);
  const live = new Map<number, SuiteProc>();
  let chain: Promise<void> = Promise.resolve();
  let failedLogged = false;
  const write = (): Promise<void> => {
    const body = JSON.stringify({ v: RECORD_VERSION, procs: [...live.values()] });
    chain = chain
      .then(() => writeFile(`${file}.tmp`, body, { mode: FILE_MODE }))
      .then(() => rename(`${file}.tmp`, file))
      .catch((error: unknown) => {
        if (failedLogged) return;
        failedLogged = true;
        const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "unknown";
        log(`${DEVICE_PIDS_FILE} record write failed (${code})`);
      });
    return chain;
  };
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
      log(`device sweep ended ${found.length} recorded leftover(s)`);
    }
  }
  await write();
  return {
    add: (proc) => {
      live.set(proc.pid, proc);
      void write();
    },
    remove: (pid) => {
      if (live.delete(pid)) void write();
    },
    flush: () => chain,
  };
};

// ---------------------------------------------------------------- guards

export interface Guard {
  readonly child: ChildProcess;
  /** Resolves when the guard has exited. */
  readonly exited: Promise<void>;
  /** Closes the guard's stdin: it does its job (stop the emulator, shut the simulator down) and exits. */
  readonly release: () => void;
  /** Cancels the guard without its job: SIGKILL to its whole group (the `sh` and its `cat`). */
  readonly cancel: () => void;
}

const makeGuard = (script: string, command: ReadonlyArray<string>, env: NodeJS.ProcessEnv): Guard => {
  // `detached`: a session and process group of its own, so the guard's `kill 0` reaches only it
  // and what it started, and nothing that signals the server's group reaches the emulator.
  const child = spawn(SH, ["-c", script, GUARD_ARGV0, ...command], {
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
    env,
  });
  child.stdin?.on("error", () => undefined);
  child.stdout?.on("error", () => undefined);
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  return {
    child,
    exited,
    release: () => {
      if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end();
    },
    cancel: () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      try {
        // The guard leads its group (`detached`): `-pid` is exactly its group.
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    },
  };
};

export interface EmulatorGuard extends Guard {
  /** The emulator's pid (the guard's first line), or null when the guard ended first. */
  readonly emulatorPid: Promise<number | null>;
}

export const guardEmulator = (command: ReadonlyArray<string>, env: NodeJS.ProcessEnv): EmulatorGuard => {
  const guard = makeGuard(EMULATOR_GUARD, command, env);
  const emulatorPid = new Promise<number | null>((resolve) => {
    let text = "";
    guard.child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const line = /^(\d+)\n/.exec(text);
      if (line !== null) resolve(Number(line[1]));
    });
    void guard.exited.then(() => resolve(null));
  });
  return { ...guard, emulatorPid };
};

export const guardShutdown = (command: ReadonlyArray<string>, env: NodeJS.ProcessEnv): Guard => {
  const guard = makeGuard(SHUTDOWN_GUARD, command, env);
  guard.child.stdout?.resume();
  return guard;
};

/** Waits at most `ms` for `p`; true when it settled in time. */
export const within = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const done = await Promise.race([p.then(() => true as const), late]);
  clearTimeout(timer);
  return done;
};
