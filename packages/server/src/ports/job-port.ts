import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { LsofListen } from "./lsof.js";
import { makePortsReader } from "./ports-service.js";

/*
 * Which port a background job serves on, when it is a server. The job's command and what it prints
 * only name ports; one of them is the job's when a process that began after the job listens on it.
 * So a command that merely asks a server that was up already is never taken for one.
 */

/** A run of tests starts a server of its own for as long as it lasts: that one is not the job. */
export const runsTests = (command: string): boolean => /(?:^|[\s;&|(:]|\.bin\/)(?:tests?|spec|e2e|playwright|vitest|jest|cypress|pytest)(?=$|[\s;&|):])/i.test(command.replace(/\bcd\s+\S+/g, ""));

/** The ports a command or its output names, in order. */
export const portsNamed = (text: string): number[] => {
  const found = new Set<number>();
  for (const m of text.matchAll(
    /(?:\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)|\[::1?\]):(\d{2,5})\b|\bhttp\.server\s+(\d{2,5})\b|(?:^|\s)(?:--port|--listen|-p|-l)[ =](\d{2,5})\b|\bport[ :=]+(\d{2,5})\b/gi,
  )) {
    const port = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
    if (port > 0 && port <= 65_535) found.add(port);
  }
  return [...found];
};

/** `ps -o etime=`: `[[dd-]hh:]mm:ss`, in ms; null when it is something else. */
export const elapsedMs = (etime: string): number | null => {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (m === null) return null;
  return (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000;
};

/** Linux counts a process's start in ticks of 10 ms since boot (`/proc/<pid>/stat`, field 22). */
const TICK_MS = 10;
export const bootTicksOf = (stat: string): number | null => {
  // The name (field 2) may hold spaces and brackets: counted from its last bracket.
  const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  return Number.isFinite(ticks) ? ticks : null;
};

/** When a process began (epoch ms); null when it is gone. */
const beganAt = async (pid: number): Promise<number | null> => {
  if (process.platform === "linux") {
    const [stat, uptime] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""), readFile("/proc/uptime", "utf8").catch(() => "")]);
    const ticks = bootTicksOf(stat);
    const up = Number.parseFloat(uptime);
    return ticks === null || !Number.isFinite(up) ? null : Date.now() - up * 1000 + ticks * TICK_MS;
  }
  const etime = await new Promise<string>((resolve) => {
    execFile("/bin/ps", ["-o", "etime=", "-p", String(pid)], { timeout: 5_000, encoding: "utf8" }, (_err, out) => resolve(typeof out === "string" ? out : ""));
  });
  const ran = elapsedMs(etime);
  return ran === null ? null : Date.now() - ran;
};

/** `ps` counts whole seconds. */
export const SLACK_MS = 2_000;

export type FindJobPort = (named: ReadonlyArray<number>, startedAt: number) => Promise<{ readonly port: number; readonly beganAt: number } | null>;

export const makeFindJobPort = (
  opts: { readonly listens?: () => Promise<ReadonlyArray<LsofListen>>; readonly beganAt?: (pid: number) => Promise<number | null> } = {},
): FindJobPort => {
  const reader = makePortsReader();
  const listens = opts.listens ?? (async () => (await reader()).listens);
  const began = opts.beganAt ?? beganAt;
  return async (named, startedAt) => {
    if (named.length === 0) return null;
    const open = await listens();
    for (const port of named) {
      for (const l of open) {
        if (l.port !== port) continue;
        const at = await began(l.pid);
        if (at !== null && at >= startedAt - SLACK_MS) return { port, beganAt: at };
      }
    }
    return null;
  };
};
