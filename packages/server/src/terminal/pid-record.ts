import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * `<dataDir>/terminal-pids`: every PTY process this data dir's server spawned and has not yet
 * seen end (node-pty's `spawn-helper` execs the shell, so it is one pid). A server that is
 * SIGKILLed runs no finalizer; the next server of the same data dir sweeps what it left behind,
 * and nothing else: a pid is killed only when it is recorded here, is now orphaned to launchd,
 * and started when the record says (so a reused pid is never hit). Only pids and times are
 * stored, never a command line or any terminal content.
 */

/** The terminal record's file; other records (the agent children) pass their own name. */
const FILE_NAME = "terminal-pids";
const FILE_MODE = 0o600;
const RECORD_VERSION = 1;
const LAUNCHD_PID = 1;
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER = 1_048_576;
/** `ps` start times have one-second resolution and the record is taken just after the spawn. */
const START_TOLERANCE_MS = 2_000;
const SIGKILL = "SIGKILL";

interface PidRecord {
  readonly pid: number;
  /** `Date.now()` right after the spawn returned. */
  readonly spawnedAt: number;
}

const isRecord = (value: unknown): value is PidRecord =>
  typeof value === "object" &&
  value !== null &&
  Number.isSafeInteger((value as PidRecord).pid) &&
  (value as PidRecord).pid > LAUNCHD_PID &&
  Number.isFinite((value as PidRecord).spawnedAt);

const parse = (text: string): PidRecord[] => {
  try {
    const body = JSON.parse(text) as { pids?: unknown };
    return Array.isArray(body.pids) ? body.pids.filter(isRecord) : [];
  } catch {
    return [];
  }
};

interface PsRow {
  readonly ppid: number;
  readonly startedAt: number;
}

/** `pid → (ppid, start time)` for the given pids that still exist. */
const psRows = (pids: ReadonlyArray<number>): Promise<Map<number, PsRow>> =>
  new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "pid=,ppid=,lstart=", "-p", pids.join(",")],
      {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
        // A fixed locale so `lstart` parses ("Fri Nov 27 22:01:03 2026", local time).
        env: { ...process.env, LC_ALL: "C" },
      },
      // `ps -p` exits 1 when none of the pids exists; its stdout is still the answer.
      (_error, stdout) => {
        const rows = new Map<number, PsRow>();
        for (const line of String(stdout).split("\n")) {
          const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (match === null) continue;
          const startedAt = Date.parse(match[3] ?? "");
          if (!Number.isFinite(startedAt)) continue;
          rows.set(Number(match[1]), { ppid: Number(match[2]), startedAt });
        }
        resolve(rows);
      },
    );
  });

export interface PidRecordStore {
  /** Records a freshly spawned PTY; resolves once the file holds it. */
  readonly add: (pid: number) => Promise<void>;
  /** Forgets an ended PTY (written in the background, in order). */
  readonly remove: (pid: number) => void;
  /** Resolves once every queued write has landed. */
  readonly flush: () => Promise<void>;
}

/**
 * At boot, before any spawn: SIGKILL each recorded pid that is orphaned to launchd and still
 * has its recorded start time, then clear the file. Returns the store for this server and how
 * many leftovers were killed.
 */
export const openPidRecord = async (
  dataDir: string,
  log: (line: string) => void,
  fileName: string = FILE_NAME,
): Promise<{ readonly store: PidRecordStore; readonly swept: number }> => {
  const file = join(dataDir, fileName);
  // The terminal record keeps its phase 5 log text; another record names its file.
  const label = fileName === FILE_NAME ? "terminal pid record" : `${fileName} record`;
  const tmp = `${file}.tmp`;
  const live = new Map<number, number>();
  let chain: Promise<void> = Promise.resolve();
  let failedLogged = false;

  /**
   * Last writer wins across processes: two servers sharing one data dir overwrite each other's
   * record (and the startup sweep reads whichever was written last). This fails safe: a pid
   * missing from the record is only ever never swept, and a recorded pid is killed only after
   * it is checked to be the shell this record spawned, so no foreign process is touched. The
   * single-instance lock (phase 8) is what rules the two-server case out for the desktop.
   */
  const write = (): Promise<void> => {
    const body = JSON.stringify({
      v: RECORD_VERSION,
      pids: [...live].map(([pid, spawnedAt]) => ({ pid, spawnedAt })),
    });
    // Atomic: a crash mid-write leaves the previous file, never a torn one.
    chain = chain
      .then(() => writeFile(tmp, body, { mode: FILE_MODE }))
      .then(() => rename(tmp, file))
      .catch((error: unknown) => {
        if (failedLogged) return;
        failedLogged = true;
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? String((error as { code: unknown }).code)
            : "unknown";
        log(`${label} write failed (${code})`);
      });
    return chain;
  };

  let swept = 0;
  const recorded = parse(await readFile(file, "utf8").catch(() => ""));
  if (recorded.length > 0) {
    const rows = await psRows(recorded.map((record) => record.pid));
    for (const record of recorded) {
      const row = rows.get(record.pid);
      if (
        row === undefined ||
        row.ppid !== LAUNCHD_PID ||
        Math.abs(record.spawnedAt - row.startedAt) > START_TOLERANCE_MS
      ) {
        continue;
      }
      try {
        process.kill(record.pid, SIGKILL);
        swept += 1;
      } catch {
        // Gone already.
      }
    }
  }
  await write();

  return {
    swept,
    store: {
      add: (pid) => {
        live.set(pid, Date.now());
        return write();
      },
      remove: (pid) => {
        if (live.delete(pid)) void write();
      },
      flush: () => chain,
    },
  };
};
