import { execFile } from "node:child_process";
import { cardWorktreeInCommand } from "../git/worktree-location.js";

/*
 * The status bar's Resources: one `ps` sample of the machine, and which owner each process tree
 * belongs to. Pure parts (`parseResourceRows`, `parseArgsRows`, `attributeProcesses`) are unit
 * tested; `sampleProcesses` runs `/bin/ps` twice (no shell, fixed locale): once for the numbers and
 * the executable, once for the command lines, which are read only to recognise an orphan and never
 * leave the server.
 *
 * Attribution, in order (a process belongs to the first owner whose tree holds it):
 * 1. a test run the board started (`ProcessTree`, keyed by its root pid);
 * 2. an agent child (`agent-pids`: card runs, chats, the account CLI) and everything below it;
 * 3. a terminal's shell (PTY) and everything below it;
 * 4. the app: the Electron main (or this server alone, headless) and its other descendants;
 * 5. an orphan: a process reparented to launchd whose command line names a card worktree, an e2e
 *    temp dir, a test run's output dir or a harness fake suite (what the orphan sweep watches),
 *    and is not an app bundle's executable (an app opened from there), and everything below it. Nothing else on the machine is shown.
 */

const PS = "/bin/ps";
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;
const KB = 1024;
const LAUNCHD_PID = 1;

export interface ResourceRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssBytes: number;
  readonly cpu: number;
  readonly startedAt: number;
  /** The executable's basename. */
  readonly name: string;
}

/** `pid rss(KB) %cpu lstart(5 fields) comm`, `LC_ALL=C`. */
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+?)\s*$/;

const basename = (path: string): string => {
  const at = path.lastIndexOf("/");
  return at === -1 ? path : path.slice(at + 1);
};

/** `ps -axo pid=,ppid=,rss=,%cpu=,lstart=,comm=` output as rows; unreadable lines are skipped. */
export const parseResourceRows = (stdout: string): ResourceRow[] => {
  const rows: ResourceRow[] = [];
  for (const line of stdout.split("\n")) {
    const m = ROW.exec(line);
    if (m === null) continue;
    const startedAt = Date.parse(m[5] ?? "");
    const cpu = Number((m[4] ?? "").replace(",", "."));
    if (!Number.isFinite(startedAt) || !Number.isFinite(cpu)) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssBytes: Number(m[3]) * KB,
      cpu,
      startedAt,
      name: basename(m[6] ?? ""),
    });
  }
  return rows;
};

/** `ps -axo pid=,args=` output as `pid → command line`. */
export const parseArgsRows = (stdout: string): Map<number, string> => {
  const args = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m !== null) args.set(Number(m[1]), m[2] ?? "");
  }
  return args;
};

/** A command line that names a place only Aftermath's runs use (see the orphan sweep). */
const ORPHAN_PLACE = /\/ae2e-[A-Za-z0-9-]|\/\.aftermath\/worktrees\/[A-Za-z0-9._-]|\/\.aftermath\/e2e\/[A-Za-z0-9._-]|\/whole-suite-[A-Za-z0-9]{6}\//;

export const namesAftermathPlace = (command: string): boolean => ORPHAN_PLACE.test(command) || cardWorktreeInCommand(command) !== null;

/**
 * An app launched through LaunchServices (`open`) is reparented to launchd too: a dev build of
 * Aftermath (its Electron) opened from a card worktree is a running app with its own window and
 * agents, never a leftover. Its executable is inside a bundle (`<x>.app/Contents/MacOS/<name>`).
 */
const APP_BUNDLE_EXECUTABLE = /^\S*?\.app\/Contents\/MacOS\/|^\/.*?\.app\/Contents\/MacOS\//;

/** A launchd child that is left over from Aftermath's runs: it names their places and is no app. */
export const isLeftover = (command: string): boolean => namesAftermathPlace(command) && !APP_BUNDLE_EXECUTABLE.test(command);

export interface Owners {
  /** The app's roots: the Electron main, or this server when it runs alone. */
  readonly appRoots: ReadonlyArray<number>;
  readonly tests: ReadonlyArray<{ readonly rootPid: number; readonly cwd: string }>;
  readonly agents: ReadonlyArray<{ readonly pid: number; readonly threadId: string | null }>;
  readonly terminals: ReadonlyArray<{ readonly pid: number; readonly terminalId: string }>;
}

export type OwnedTree =
  | { readonly kind: "app"; readonly rootPid: number; readonly processes: ReadonlyArray<ResourceRow> }
  | { readonly kind: "test"; readonly rootPid: number; readonly cwd: string; readonly processes: ReadonlyArray<ResourceRow> }
  | { readonly kind: "agent"; readonly rootPid: number; readonly threadId: string | null; readonly processes: ReadonlyArray<ResourceRow> }
  | { readonly kind: "terminal"; readonly rootPid: number; readonly terminalId: string; readonly processes: ReadonlyArray<ResourceRow> }
  | { readonly kind: "orphan"; readonly rootPid: number; readonly processes: ReadonlyArray<ResourceRow> };

/**
 * Splits `rows` into owned trees (see the order above). An owner whose root is not in `rows`
 * (exited) has no tree. Several agent children of one thread make one tree each; the caller merges.
 */
export const attributeProcesses = (
  rows: ReadonlyArray<ResourceRow>,
  args: ReadonlyMap<number, string>,
  owners: Owners,
): OwnedTree[] => {
  const byPid = new Map<number, ResourceRow>();
  const childrenOf = new Map<number, number[]>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    const siblings = childrenOf.get(row.ppid);
    if (siblings === undefined) childrenOf.set(row.ppid, [row.pid]);
    else siblings.push(row.pid);
  }
  const taken = new Set<number>();
  /** The root and its descendants not yet taken; a taken process ends the walk below it. */
  const claim = (rootPid: number): ResourceRow[] => {
    const root = byPid.get(rootPid);
    if (root === undefined || taken.has(rootPid) || rootPid <= LAUNCHD_PID) return [];
    const out: ResourceRow[] = [];
    const queue = [rootPid];
    taken.add(rootPid);
    for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
      const row = byPid.get(pid);
      if (row !== undefined) out.push(row);
      for (const child of childrenOf.get(pid) ?? []) {
        if (taken.has(child)) continue;
        taken.add(child);
        queue.push(child);
      }
    }
    return out;
  };
  // Owner roots are reserved first, so an inner owner (an agent below the app) is never swallowed
  // by an outer one's walk, whatever the order of the claims.
  const ownerRoots = [...owners.tests.map((t) => t.rootPid), ...owners.agents.map((a) => a.pid), ...owners.terminals.map((t) => t.pid)];
  const reserved = new Set(ownerRoots.filter((pid) => byPid.has(pid)));
  const claimOwner = (rootPid: number): ResourceRow[] => {
    if (!reserved.has(rootPid)) return [];
    reserved.delete(rootPid);
    for (const pid of reserved) taken.add(pid);
    const out = claim(rootPid);
    for (const pid of reserved) taken.delete(pid);
    return out;
  };
  const trees: OwnedTree[] = [];
  for (const t of owners.tests) {
    const processes = claimOwner(t.rootPid);
    if (processes.length > 0) trees.push({ kind: "test", rootPid: t.rootPid, cwd: t.cwd, processes });
  }
  for (const a of owners.agents) {
    const processes = claimOwner(a.pid);
    if (processes.length > 0) trees.push({ kind: "agent", rootPid: a.pid, threadId: a.threadId, processes });
  }
  for (const t of owners.terminals) {
    const processes = claimOwner(t.pid);
    if (processes.length > 0) trees.push({ kind: "terminal", rootPid: t.pid, terminalId: t.terminalId, processes });
  }
  const app: ResourceRow[] = [];
  for (const root of owners.appRoots) app.push(...claim(root));
  if (app.length > 0) trees.push({ kind: "app", rootPid: app[0]?.pid ?? owners.appRoots[0] ?? 0, processes: app });
  for (const row of rows) {
    if (row.ppid !== LAUNCHD_PID || taken.has(row.pid) || !isLeftover(args.get(row.pid) ?? "")) continue;
    const processes = claim(row.pid);
    if (processes.length > 0) trees.push({ kind: "orphan", rootPid: row.pid, processes });
  }
  return trees;
};

const run = (argv: ReadonlyArray<string>): Promise<string | null> =>
  new Promise((resolve) => {
    try {
      execFile(
        PS,
        [...argv],
        { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, env: { ...process.env, LC_ALL: "C" } },
        (error, stdout) => resolve(error === null ? String(stdout) : null),
      );
    } catch {
      resolve(null); // a spawn refused outright (a sandbox)
    }
  });

/** One sample of the machine, or null when `ps` cannot run. */
export const sampleProcesses = async (): Promise<{ rows: ResourceRow[]; args: Map<number, string> } | null> => {
  const [numbers, commands] = await Promise.all([
    run(["-axo", "pid=,ppid=,rss=,%cpu=,lstart=,comm="]),
    run(["-axo", "pid=,args="]),
  ]);
  if (numbers === null) return null;
  return { rows: parseResourceRows(numbers), args: commands === null ? new Map() : parseArgsRows(commands) };
};
