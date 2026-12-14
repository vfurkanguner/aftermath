import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { currentRunId } from "./run-id";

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

export type MacNames = ReturnType<typeof macNames>;
export type MacNameCheck = { test: string; before: MacNames; after: MacNames };

/**
 * One spec's Mac-name guard, kept in files in the lane's output dir (`testInfo.project.outputDir`)
 * instead of module variables, named with the run's id (helpers/run-id.ts). The id, not the dir,
 * scopes them to one run: a CLI run clears the dir at its start, but Playwright's test server (UI
 * mode, the VS Code extension) keeps it between runs, so an earlier run's flag would skip the spec
 * and its checks would show in this run's evidence. A spec that runs in "default" mode gets a new
 * worker after a failed test, and the new worker (same run, same id) must keep all three:
 * - the baseline: the names read before the spec's first test. A later worker reads it from the
 *   file, never again from the Mac, so a rename that no afterEach caught (a hook that threw before
 *   its check) still shows;
 * - the flag ("this Mac renamed itself during one of the spec's tests: no further adverts"), set
 *   by a check that differs, and by a later worker that finds the names already changed;
 * - every test's check, for the spec's evidence (each worker's afterAll writes it whole).
 */
export function macNameGuard(outputDir: string, spec: string, runId: string = currentRunId()) {
  const file = (what: string): string => join(outputDir, macNameGuardFile(spec, runId, what));
  const baselineFile = file("names-before.json");
  const renamedFile = file("renamed.json");
  const checksFile = file("name-checks.jsonl");
  const same = (a: MacNames, b: MacNames): boolean => a.computerName === b.computerName && a.localHostName === b.localHostName;
  const mark = (before: MacNames, after: MacNames): void => {
    if (!existsSync(renamedFile)) writeFileSync(renamedFile, JSON.stringify({ before, after }));
  };
  return {
    /** beforeAll: the spec's baseline (read and stored by its first worker; read back by later ones). */
    baseline(): MacNames {
      mkdirSync(outputDir, { recursive: true });
      const now = macNames();
      if (!existsSync(baselineFile)) {
        writeFileSync(baselineFile, JSON.stringify(now));
        return now;
      }
      const before = JSON.parse(readFileSync(baselineFile, "utf8")) as MacNames;
      if (!same(before, now)) mark(before, now);
      return before;
    },
    /** beforeEach: true once any of the spec's tests (in any worker) saw the names change. */
    renamed(): boolean {
      return existsSync(renamedFile);
    },
    /** afterEach: record the test's check, and flag a change. */
    check(test: string, before: MacNames, after: MacNames): void {
      mkdirSync(outputDir, { recursive: true });
      appendFileSync(checksFile, `${JSON.stringify({ test, before, after } satisfies MacNameCheck)}\n`);
      if (!same(before, after)) mark(before, after);
    },
    /** afterAll: every check of the spec so far, from every worker. */
    checks(): MacNameCheck[] {
      if (!existsSync(checksFile)) return [];
      return readFileSync(checksFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as MacNameCheck);
    },
  };
}

/** A guard file's name: `<spec>.<run id>.mac-<what>` (`names-before.json`, `renamed.json`, `name-checks.jsonl`). */
export function macNameGuardFile(spec: string, runId: string, what: string): string {
  return `${spec}.${runId}.mac-${what}`;
}

/** Our `dns-sd` processes (by service type in their argv) still alive anywhere on the machine. */
export function dnsSdProcessesFor(type: string): string[] {
  const out = spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout;
  // The guard names itself `aftermath-dns-sd-guard` (its `dns-sd` may be a test stand-in).
  return out.split("\n").filter((l) => (l.includes(DNS_SD) || l.includes(GUARD_ARGV0)) && l.includes(type) && !l.includes(" -B ") && !l.includes(" -L "));
}

/** The guard of `type`'s advert: the group leader among our `dns-sd` guard processes (its stdin reader is a member). */
export function guardPidsFor(type: string): number[] {
  return guardsIn(psGroups(), type).map((g) => g.pid);
}

/**
 * The guards of `type`'s advert only (`dns-sd -R`). The server runs its browse (`-B`) and lookup
 * (`-L`) of the same type under the same guard (packages/server/src/remote/bonjour.ts), so
 * `guardPidsFor` also counts a signed-in host's own discovery browse.
 */
export function advertGuardPidsFor(type: string): number[] {
  return advertGuardsIn(psGroups(), type);
}

const psGroups = (): string => spawnSync("/bin/ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8" }).stdout;

/** From `ps -axo pid=,pgid=,command=` output: the guards of `type` (group leaders named `GUARD_ARGV0`). */
export function guardsIn(ps: string, type: string): { pid: number; command: string }[] {
  const guards: { pid: number; command: string }[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m === null || m[1] !== m[2] || !m[3]!.includes(GUARD_ARGV0) || !m[3]!.includes(type)) continue;
    guards.push({ pid: Number(m[1]), command: m[3]! });
  }
  return guards;
}

/** From `ps -axo pid=,pgid=,command=` output: the guards of `type`'s advert (`-R`) only. */
export function advertGuardsIn(ps: string, type: string): number[] {
  return guardsIn(ps, type)
    .filter((g) => / -R /.test(g.command))
    .map((g) => g.pid);
}
