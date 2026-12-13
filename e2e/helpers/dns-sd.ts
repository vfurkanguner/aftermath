import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

/*
 * Phase 14 harness: the LAN's view of the advert, through macOS's own mDNSResponder, query-only
 * (`dns-sd -B` browses, `dns-sd -L` resolves; neither registers anything). Every process started
 * here is killed by `stopAll` (the spec's afterEach), so nothing outlives a test.
 */

const DNS_SD = "/usr/bin/dns-sd";
const DOMAIN = "local";
/** `packages/server/src/remote/dns-sd.ts`: the guard's `$0`. */
const GUARD_ARGV0 = "aftermath-dns-sd-guard";
/** `dns-sd` prints the time as `%2d:…` in local time, so before 10:00 a line starts with a space. */
const BROWSE_LINE = /^\s*\S+\s+(Add|Rmv)\s+\d+\s+\d+\s+\S+\s+\S+\s+(.+)$/;
const REACHED = /can be reached at (\S+):(\d+) /;

/** The single-digit local hour the morning zone is picked for (`dns-sd` space-pads hours 0–9). */
const MORNING_HOUR = 5;
const HOURS_PER_DAY = 24;
/** `Etc/GMT±N` spans UTC−12 … UTC+14. */
const ETC_OFFSET_MIN = -12;

/**
 * Remote advert investigation (2026-12-02): `dns-sd` prints each event's time as `%2d:%02d:%02d.%03d`
 * in its own local time, so before 10:00 a line starts with a space. A zone where it is 0x:xx now, so
 * a run reaches that shape at any hour (a `dns-sd` started with `TZ=` set to it).
 */
export function morningTimeZone(now: Date = new Date()): { zone: string; hour: number } {
  let offset = MORNING_HOUR - now.getUTCHours();
  if (offset < ETC_OFFSET_MIN) offset += HOURS_PER_DAY;
  // `Etc/GMT-3` is UTC+3: the sign is inverted (POSIX).
  const zone = offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(now));
  return { zone, hour };
}

/** `tz`: the time zone this `dns-sd` prints its times in (default: the Mac's). */
export type DnsSdOptions = { tz?: string };

const running = new Set<ChildProcess>();
const start = (args: string[], opts: DnsSdOptions = {}): ChildProcess => {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", LC_ALL: "C", ...(opts.tz === undefined ? {} : { TZ: opts.tz }) };
  const child = spawn(DNS_SD, args, { stdio: ["ignore", "pipe", "ignore"], env });
  running.add(child);
  child.once("exit", () => running.delete(child));
  return child;
};

export function stopAll(): void {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
}

export type BrowseEvent = { at: number; op: "Add" | "Rmv"; name: string };

/** A running `dns-sd -B <type>`: its events (epoch ms) and the instances up now. */
export type Browser = { events: BrowseEvent[]; present(): string[]; stop(): void };

export function browse(type: string, opts: DnsSdOptions = {}): Browser {
  const child = start(["-B", type, DOMAIN], opts);
  const events: BrowseEvent[] = [];
  const count = new Map<string, number>();
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const m = BROWSE_LINE.exec(line);
    if (m === null) return;
    const op = m[1] as "Add" | "Rmv";
    const name = m[2]!;
    events.push({ at: Date.now(), op, name });
    count.set(name, (count.get(name) ?? 0) + (op === "Add" ? 1 : -1));
  });
  return {
    events,
    present: () => [...count].filter(([, n]) => n > 0).map(([name]) => name),
    stop: () => {
      child.kill("SIGKILL");
      running.delete(child);
    },
  };
}

/** The instances of `type` seen up after browsing for `ms`. */
export async function presentAfter(type: string, ms: number, opts: DnsSdOptions = {}): Promise<string[]> {
  const b = browse(type, opts);
  await new Promise((r) => setTimeout(r, ms));
  const names = b.present();
  b.stop();
  return names;
}

/** Waits (≤ `ms`) for the first instance of `type`; its name and how long it took, or null. */
export async function firstInstance(type: string, ms: number, opts: DnsSdOptions = {}): Promise<{ name: string; afterMs: number } | null> {
  const started = Date.now();
  const b = browse(type, opts);
  try {
    while (Date.now() - started <= ms) {
      const name = b.present()[0];
      if (name !== undefined) return { name, afterMs: Date.now() - started };
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  } finally {
    b.stop();
  }
}

/** Resolves an instance: target, port and the TXT record as key/value pairs; null after `ms`. */
export function lookup(name: string, type: string, ms: number, opts: DnsSdOptions = {}): Promise<{ target: string; port: number; txt: Record<string, string> } | null> {
  return new Promise((resolve) => {
    const child = start(["-L", name, type, DOMAIN], opts);
    let reached: { target: string; port: number } | undefined;
    const finish = (v: { target: string; port: number; txt: Record<string, string> } | null) => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), ms);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const at = REACHED.exec(line);
      if (at !== null) {
        reached = { target: at[1]!, port: Number(at[2]) };
        return;
      }
      if (reached === undefined) return;
      const txt: Record<string, string> = {};
      for (const kv of line.trim().split(/\s+/)) txt[kv.slice(0, kv.indexOf("="))] = kv.slice(kv.indexOf("=") + 1);
      finish({ ...reached, txt });
    });
  });
}

/**
 * Phase 14 Task 8 (`spoofed-advert`): a harness advert, `dns-sd -R <name> <type> local <port> k=v…`,
 * as a LAN peer would publish one (a service instance only: it never names this Mac). Resolves once
 * `dns-sd` reports it registered; `stopAll` (or `stop`) withdraws it.
 */
export async function register(name: string, type: string, port: number, txt: Record<string, string>, ms: number): Promise<{ stop(): void }> {
  const child = start(["-R", name, type, DOMAIN, String(port), ...Object.entries(txt).map(([k, v]) => `${k}=${v}`)]);
  const stop = () => {
    child.kill("SIGKILL");
    running.delete(child);
  };
  const registered = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (!/Name now registered and active/.test(line)) return;
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!registered) {
    stop();
    throw new Error(`dns-sd -R ${name} ${type}: not registered within ${ms} ms`);
  }
  return { stop };
}

/** This Mac's names (System Settings → Sharing): a run must leave them as it found them. */
export function macNames(): { computerName: string; localHostName: string } {
  const get = (key: string) => spawnSync("/usr/sbin/scutil", ["--get", key], { encoding: "utf8" }).stdout.trim();
  return { computerName: get("ComputerName"), localHostName: get("LocalHostName") };
}

/**
 * The Mac-name guard's flag ("this Mac renamed itself during one of `spec`'s tests: no further
 * adverts"), kept as a file in the lane's output dir (`testInfo.project.outputDir`, cleared at each
 * run's start) instead of a module variable: a failed test restarts the worker, and the spec's
 * later tests must still see the flag in the new one.
 */
const macRenamedFile = (outputDir: string, spec: string): string => join(outputDir, `${spec}.mac-renamed.json`);
export function macRenamed(outputDir: string, spec: string): boolean {
  return existsSync(macRenamedFile(outputDir, spec));
}
export function markMacRenamed(outputDir: string, spec: string, names: { before: unknown; after: unknown }): void {
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(macRenamedFile(outputDir, spec), JSON.stringify(names));
}

/** Our `dns-sd` processes (by service type in their argv) still alive anywhere on the machine. */
export function dnsSdProcessesFor(type: string): string[] {
  const out = spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout;
  // The guard names itself `aftermath-dns-sd-guard` (its `dns-sd` may be a test stand-in).
  return out.split("\n").filter((l) => (l.includes(DNS_SD) || l.includes(GUARD_ARGV0)) && l.includes(type) && !l.includes(" -B ") && !l.includes(" -L "));
}

/** The guard of `type`'s advert: the group leader among our `dns-sd` guard processes (its stdin reader is a member). */
export function guardPidsFor(type: string): number[] {
  const out = spawnSync("/bin/ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8" }).stdout;
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m === null || m[1] !== m[2] || !m[3]!.includes(GUARD_ARGV0) || !m[3]!.includes(type)) continue;
    pids.push(Number(m[1]));
  }
  return pids;
}
