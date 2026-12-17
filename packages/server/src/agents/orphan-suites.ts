import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cardWorktreeInCommand } from "../git/worktree-location.js";

/*
 * Hotfix (2026-12-09): the board-test harness's own unit tests started fake e2e suites
 * (`<tmp>/whole-suite-XXXXXX/suite.cjs --output …`) in their own process group. A test worker that
 * died (a merge check's timeout, a SIGKILLed vitest) left them running for days, waiting for a go
 * file in a temp dir already deleted: 32 of them put the Mac's load at ~440. Test runs killed
 * partway leave the same kind of orphan (an Electron, a Playwright worker, a dev server).
 *
 * The fixtures now exit on their own, the tests kill their groups, and the runner kills its tree;
 * this periodic sweep is the floor. It kills a process only when ALL of these hold:
 * - it is orphaned (its parent is launchd, ppid 1) and started more than `ORPHAN_MIN_AGE_MS` ago;
 * - its command line names one of these, and that place is dead:
 *   - a harness fake suite, `<node> <dir>/whole-suite-XXXXXX/suite.cjs --output …`: its dir is gone;
 *   - an e2e temp dir `<tmp>/ae2e-…` (the main-check checkout): the dir is gone;
 *   - a test run's output dir `<worktree>/.aftermath/e2e/<run>`: the dir is gone;
 *   - a card worktree (AFT-584: `<dataDir>-worktrees/<project key>/<slug>`, `cardWorktreeInCommand`;
 *     before it `<root>/.aftermath/worktrees/<slug>`): the worktree is gone, or it is one of
 *     THIS server's card worktrees (its own database) and no live run of this server uses it.
 *     A worktree this server does not know (another Aftermath's, an e2e instance's) is never
 *     judged idle here: only its owner knows its runs (review round 3).
 * Only that pid is signalled (never its group): no other process is ever touched.
 */

const PS = "/bin/ps";
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;
const LAUNCHD_PID = 1;
/** A process younger than this is left alone, whatever it looks like. */
export const ORPHAN_MIN_AGE_MS = 10 * 60_000;
/** How often the server looks. */
export const ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;

/** `<node> <dir>/whole-suite-XXXXXX/suite.cjs --output <dir>`; group 1 is the temp dir. */
const FAKE_SUITE = /^\S*node\S*\s+(\/\S*\/whole-suite-[A-Za-z0-9]{6})\/suite\.cjs\s+--output\s/;
/** Group 1: an e2e temp dir (`ae2e-main-<pid>-XXXXXX`, …). */
const AE2E_DIR = /(?:^|[\s='"])(\/\S*?\/ae2e-[A-Za-z0-9-]+)(?=\/|\s|$|['"])/;
/** Group 1: a test run's output dir. */
const RUN_OUTPUT_DIR = /(?:^|[\s='"])(\/\S*?\/\.aftermath\/e2e\/[A-Za-z0-9._-]+)(?=\/|\s|$|['"])/;
/** Group 1: a card worktree at the legacy, in-project location (AFT-584: not yet moved). */
const CARD_WORKTREE = /(?:^|[\s='"])(\/\S*?\/\.aftermath\/worktrees\/[A-Za-z0-9._-]+)(?=\/|\s|$|['"])/;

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

export interface OwnWorktrees {
  readonly known: ReadonlySet<string>;
  readonly live: ReadonlySet<string>;
}

export interface SweepWorld {
  readonly dirExists: (dir: string) => boolean;
  /**
   * This server's own card worktrees (`known`) and those a live run of it uses (`live`); null:
   * unknown (only a gone worktree counts then).
   */
  readonly worktrees: OwnWorktrees | null;
}

/** Why `command` is a leftover, or null when it is not one (see the rules above). */
export const leftoverReason = (command: string, world: SweepWorld): string | null => {
  const suite = FAKE_SUITE.exec(command);
  if (suite !== null) return world.dirExists(suite[1] as string) ? null : "fake-suite";
  const temp = AE2E_DIR.exec(command);
  if (temp !== null && !world.dirExists(temp[1] as string)) return "e2e-temp";
  const out = RUN_OUTPUT_DIR.exec(command);
  if (out !== null && !world.dirExists(out[1] as string)) return "run-output";
  const tree = CARD_WORKTREE.exec(command)?.[1] ?? cardWorktreeInCommand(command);
  if (tree !== null && tree !== undefined) {
    const dir = tree;
    if (!world.dirExists(dir)) return "worktree-gone";
    const own = world.worktrees;
    if (own !== null && own.known.has(dir) && !own.live.has(dir)) return "worktree-idle";
  }
  return null;
};

/** The rows that are leftovers: orphaned, old enough, and naming a dead place. */
export const orphanLeftovers = (
  rows: ReadonlyArray<CommandRow>,
  now: number,
  world: SweepWorld = { dirExists: existsSync, worktrees: null },
): CommandRow[] =>
  rows.filter((r) => {
    if (r.ppid !== LAUNCHD_PID || r.pid <= LAUNCHD_PID || r.pid === process.pid) return false;
    if (now - r.startedAt < ORPHAN_MIN_AGE_MS) return false;
    return leftoverReason(r.command, world) !== null;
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

/** A card worktree as the sweep weighs it: its card, and the chats whose live turn may use it. */
export interface CardWorktreeView {
  readonly path: string;
  readonly cardId: string | null;
  /** The card's chat and the worktree's own thread (null when there is none). */
  readonly chats: ReadonlyArray<string | null>;
}

/**
 * This server's card worktrees and the live ones: a live run of its card uses it, or (follow-ups
 * batch 4) a chat turn of its card's chat is live. An owner's chat turn is not a run: one that
 * backgrounds `pnpm dev` in a card in Human Review must keep it while the turn is live.
 */
export const ownWorktrees = (
  rows: ReadonlyArray<CardWorktreeView>,
  liveCards: ReadonlySet<string>,
  chatLive: (threadId: string) => boolean,
): OwnWorktrees => ({
  known: new Set(rows.map((w) => w.path)),
  live: new Set(
    rows
      .filter((w) => (w.cardId !== null && liveCards.has(w.cardId)) || w.chats.some((t) => t !== null && chatLive(t)))
      .map((w) => w.path),
  ),
});

/** Set by the board engine: its own card worktrees and the live ones (null when it cannot say). */
let liveWorktreesOf: (() => Promise<OwnWorktrees | null>) | null = null;
/**
 * Sets the reader; returns its clear, for the engine's scope finalizer (a torn-down engine's
 * closure over its closed database is never called again). The clear leaves a newer reader alone.
 */
export const setLiveWorktrees = (read: (() => Promise<OwnWorktrees | null>) | null): (() => void) => {
  liveWorktreesOf = read;
  return () => {
    if (liveWorktreesOf === read) liveWorktreesOf = null;
  };
};
/** Whether an engine's reader is set (tests). */
export const liveWorktreesSet = (): boolean => liveWorktreesOf !== null;

/** One sweep: SIGKILLs every leftover; logs (every time) and resolves the count killed. */
export const sweepOrphanSuites = async (): Promise<number> => {
  const rows = await commandTable();
  if (rows === null) {
    log("orphan sweep: ps failed, nothing checked");
    return 0;
  }
  const live = liveWorktreesOf === null ? null : await liveWorktreesOf().catch(() => null);
  let killed = 0;
  for (const r of orphanLeftovers(rows, Date.now(), { dirExists: existsSync, worktrees: live })) {
    try {
      process.kill(r.pid, "SIGKILL");
      killed += 1;
    } catch {
      // Gone already.
    }
  }
  log(`orphan sweep: killed ${killed} leftover process(es)`);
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
