import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { type LsofListen, parseLsofCwd, parseLsofListen } from "./lsof.js";
import { readProcPorts } from "./proc-ports.js";

/*
 * The status bar's Ports (2026-12-15): `lsof` run without a shell, its fields parsed (`lsof.ts`); on Linux, `/proc` (`proc-ports.ts`).
 * Two reads per ask: the listening TCP sockets, then the working directory of the processes that
 * hold them. Reading only: nothing here signals or touches a process. Asks that arrive together (two
 * windows, the popover and the bar) share one read, and a read stays fresh for `FRESH_MS`.
 */

const LSOF = "/usr/sbin/lsof";
const LSOF_MS = 5_000;
const MAX_BUFFER = 8 * 1024 * 1024;
/** A read this young answers the next ask too: the fastest poll (the open popover) is 5 s. */
const FRESH_MS = 2_000;

export interface LsofSnapshot {
  readonly listens: ReadonlyArray<LsofListen>;
  readonly cwds: ReadonlyMap<number, string>;
}

/**
 * lsof's stdout. It exits 1 when one of the asked pids is gone, or when nothing matches, with the
 * rest still printed, so its output is read whatever the exit status; only a failure to run (it is
 * missing, the time ran out) answers empty.
 */
const runLsof = (args: ReadonlyArray<string>): Promise<string> =>
  new Promise((resolve) => {
    execFile(LSOF, [...args], { timeout: LSOF_MS, maxBuffer: MAX_BUFFER, encoding: "utf8" }, (_err, stdout) => resolve(typeof stdout === "string" ? stdout : ""));
  });

export const readLsof = async (): Promise<LsofSnapshot> => {
  if (process.platform === "linux") return readProcPorts();
  if (!existsSync(LSOF)) return { listens: [], cwds: new Map() };
  const listens = parseLsofListen(await runLsof(["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]));
  const pids = [...new Set(listens.map((l) => l.pid))];
  const cwds = pids.length === 0 ? new Map<number, string>() : parseLsofCwd(await runLsof(["-a", "-d", "cwd", "-p", pids.join(","), "-F", "pn"]));
  return { listens, cwds };
};

/** `read` shared by the asks that arrive while it runs, and reused for `freshMs` after. */
export const makePortsReader = (opts: { readonly read?: () => Promise<LsofSnapshot>; readonly freshMs?: number; readonly now?: () => number } = {}) => {
  const read = opts.read ?? readLsof;
  const freshMs = opts.freshMs ?? FRESH_MS;
  const now = opts.now ?? Date.now;
  let last: { at: number; snapshot: LsofSnapshot } | null = null;
  let inFlight: Promise<LsofSnapshot> | null = null;
  return (fresh = false): Promise<LsofSnapshot> => {
    if (!fresh && last !== null && now() - last.at < freshMs) return Promise.resolve(last.snapshot);
    if (inFlight !== null) return inFlight;
    const p = read()
      .then((snapshot) => {
        last = { at: now(), snapshot };
        return snapshot;
      })
      .finally(() => {
        inFlight = null;
      });
    inFlight = p;
    return p;
  };
};
