import { type ProcRow, processTable } from "../kanban/suite-pids.js";
import { openPidRecord, type PidRecordStore } from "../terminal/pid-record.js";
import { type AgentGuard, makeAgentGuard } from "./agent-guard.js";

/*
 * `<dataDir>/agent-pids`: every agent CLI child (`claude`) this data dir's server spawned and has
 * not yet seen exit. It is the terminal record (`openPidRecord`) under another file name, so the
 * sweep rules are the same: at boot a pid is killed only when it is recorded here, is orphaned to
 * launchd, and still has its recorded start time. A reused pid is never hit, and nothing is ever
 * found or killed by name.
 *
 * Two ways a child outlives its server, and what covers each:
 * - the desktop main dies and the utility process gets to run JS: `parentPort` emits `close`, and
 *   the live children get SIGTERM, then SIGKILL after `AGENT_KILL_GRACE_MS` (the fast path);
 * - the server is SIGKILLed: no JS runs, the child is reparented to launchd. The agent guard
 *   (`agent-guard.ts`) sees its pipe close and ends the child and its commands within seconds; the
 *   next server of this data dir sweeps whatever is left (the floor).
 *
 * On Electron 45 the second is the path that actually runs: a probe saw no `close` when the main was
 * SIGKILLed (the utility process died with it), on `child.kill()` (SIGTERM, then a graceful exit)
 * or on `app.quit()`. An idle `claude` also ends by itself at its stdin's EOF; one that is running a
 * command does so only when the command ends, which is why the guard is there.
 *
 * Per thread (card sub-chats): each live child carries the thread its turn runs for (null for the
 * account CLI's children). `sweepThread` ends one thread's `claude` child and everything below it
 * (its Bash tool children and background tasks), found by walking `ppid` chains down from the
 * recorded pid in one `ps` snapshot. Nothing outside that tree is touched: not the owner's
 * terminals in the same worktree, not another thread's turn. The children are not detached (they
 * share the server's process group), so a group kill would hit the server: the walk is per pid.
 * Known limit: a descendant that the `claude` child orphaned before it exited is reparented to
 * launchd and cannot be found by `ppid`; the sweep covers what is still in the tree at hide time.
 */

export const AGENT_PIDS_FILE = "agent-pids";
/** The SIGTERM → SIGKILL grace for agent children when the desktop goes away. */
export const AGENT_KILL_GRACE_MS = 2_000;
/** How often the close path checks whether the SIGTERMed children are gone. */
const KILL_POLL_MS = 50;
const EXIT_OK = 0;
const SIGTERM = "SIGTERM";
const SIGKILL = "SIGKILL";

const log = (line: string): void => console.error(`[server] ${line}`);

/** Every agent child this server spawned that has not exited yet, with its thread (if any). */
const live = new Map<number, string | null>();
let record: PidRecordStore | undefined;
/** Opened with the record, at boot: a unit test that only uses the hooks starts no guard. */
let guard: AgentGuard | undefined;

/**
 * The adapter's child hooks. A pid is in `live` only between its spawn and its `exit` event, and
 * Node reaps the child before that event: so while a pid is here it is still our child, never a
 * reused number.
 */
export const agentChildHooks = {
  onChildSpawned: (pid: number, threadId?: string): void => {
    live.set(pid, threadId ?? null);
    void record?.add(pid);
    guard?.add(pid);
  },
  onChildExited: (pid: number): void => {
    live.delete(pid);
    record?.remove(pid);
    guard?.remove(pid);
  },
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signalAll = (signal: typeof SIGTERM | typeof SIGKILL): void => {
  for (const pid of live.keys()) {
    try {
      process.kill(pid, signal);
    } catch {
      live.delete(pid); // gone already
    }
  }
};

let exiting = false;

/**
 * Set by the server's SIGTERM/SIGINT handler: a graceful shutdown (`close`: turns, PTYs, records,
 * the database) is running and ends with its own exit, which the close path must not cut short.
 */
export const beginGracefulShutdown = (): void => {
  exiting = true;
};

/** The desktop went away: SIGTERM every live agent child, SIGKILL what is left after the grace, exit. */
const killChildrenAndExit = async (): Promise<void> => {
  // Already exiting, gracefully or through here: a no-op.
  if (exiting) return;
  exiting = true;
  log(`desktop gone: stopping ${live.size} agent child(ren)`);
  signalAll(SIGTERM);
  const deadline = Date.now() + AGENT_KILL_GRACE_MS;
  while (live.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, KILL_POLL_MS));
    for (const pid of live.keys()) if (!isAlive(pid)) live.delete(pid);
  }
  signalAll(SIGKILL);
  await record?.flush();
  process.exit(EXIT_OK);
};

/** Every live agent child with its thread (null: the account CLI's), for the status bar's Resources. */
export const liveAgentChildren = (): ReadonlyArray<{ readonly pid: number; readonly threadId: string | null }> =>
  [...live].map(([pid, threadId]) => ({ pid, threadId }));

/** The live agent children recorded for `threadId`. */
export const agentPidsOf = (threadId: string): ReadonlyArray<number> =>
  [...live].filter(([, thread]) => thread === threadId).map(([pid]) => pid);

const LAUNCHD_PID = 1;

const sendSignal = (pid: number, signal: typeof SIGTERM | typeof SIGKILL): void => {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already.
  }
};

/**
 * Every process below `roots` in `table` (`ppid` chains), with its start time. Never launchd, never
 * this server, never a root itself.
 */
const descendantsOf = (table: ReadonlyMap<number, ProcRow>, roots: ReadonlyArray<number>): Map<number, number> => {
  const childrenOf = new Map<number, number[]>();
  for (const [pid, row] of table) {
    const siblings = childrenOf.get(row.ppid);
    if (siblings === undefined) childrenOf.set(row.ppid, [pid]);
    else siblings.push(pid);
  }
  const rootSet = new Set(roots);
  const found = new Map<number, number>();
  const queue = [...roots];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const pid of childrenOf.get(next) ?? []) {
      const row = table.get(pid);
      if (row === undefined || pid <= LAUNCHD_PID || pid === process.pid || rootSet.has(pid) || found.has(pid)) {
        continue;
      }
      found.set(pid, row.startedAt);
      queue.push(pid);
    }
  }
  return found;
};

/**
 * Ends one thread's agent children and everything they spawned: SIGTERM to the recorded `claude`
 * children of `threadId` and their descendants (one `ps` walk), then, after `graceMs`, SIGKILL to
 * what is left. Returns how many processes it signalled; 0, without running `ps`, when the thread
 * has no live child.
 *
 * Scope: only the roots live for `threadId` when the sweep starts, and what is below them. A root
 * recorded later (a new turn in the same chat during the grace) is never signalled.
 *
 * Identity (pid reuse): a root is signalled only while it is still in `live` for this thread (our
 * unreaped child, so never a reused number). A descendant is SIGKILLed only when a fresh `ps` still
 * shows it with the start time the first walk saw; children it spawned during the grace are found
 * by walking that fresh table down from the verified processes.
 */
export const sweepThread = async (
  threadId: string,
  graceMs: number = AGENT_KILL_GRACE_MS,
  onSignalled?: () => void,
): Promise<number> => {
  // The roots are the snapshot taken here: a turn recorded for this thread after the sweep began
  // (the owner wrote in the chat during the grace) is never ours to touch.
  const roots = agentPidsOf(threadId).slice();
  if (roots.length === 0) {
    onSignalled?.();
    return 0;
  }
  const rootsStillLive = (): number[] => {
    const now = new Set(agentPidsOf(threadId));
    return roots.filter((pid) => now.has(pid));
  };
  const table = await processTable();
  if (table === null) log(`thread sweep ${threadId}: ps failed, descendants unknown`);
  // The walk starts from the roots still live once the table is read: a root that exited
  // meanwhile (its pid free for reuse) never seeds it.
  const liveRoots = rootsStillLive();
  const below = table === null ? new Map<number, number>() : descendantsOf(table, liveRoots);
  const signalled = new Set<number>();
  for (const pid of [...liveRoots, ...below.keys()]) {
    sendSignal(pid, SIGTERM);
    signalled.add(pid);
  }
  onSignalled?.();

  let pending = [...signalled];
  const deadline = Date.now() + graceMs;
  while (pending.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, KILL_POLL_MS));
    pending = pending.filter(isAlive);
  }

  let killed = 0;
  if (pending.length > 0) {
    const fresh = await processTable();
    if (fresh === null) log(`thread sweep ${threadId}: ps failed after the grace, descendants unknown`);
    const rootsLeft = rootsStillLive();
    const verified =
      fresh === null ? [] : [...below].filter(([pid, startedAt]) => fresh.get(pid)?.startedAt === startedAt).map(([pid]) => pid);
    const spawnedSince = fresh === null ? [] : [...descendantsOf(fresh, [...rootsLeft, ...verified]).keys()];
    for (const pid of new Set([...rootsLeft, ...verified, ...spawnedSince])) {
      sendSignal(pid, SIGKILL);
      signalled.add(pid);
      killed += 1;
    }
  }
  log(`thread sweep ${threadId}: signalled ${signalled.size} process(es), ${killed} after the grace`);
  return signalled.size;
};

/**
 * C1 §8: the Claude adapter's `endProcessTree`, for a card turn that failed or was cut. Starts a
 * `sweepThread` and resolves once its SIGTERM wave went out (the tree was walked while the
 * `claude` child still ran); the SIGKILL for what is left after the grace runs on its own. Never
 * rejects: a failed sweep is logged.
 */
export const endThreadTree = (threadId: string, graceMs: number = AGENT_KILL_GRACE_MS): Promise<void> =>
  new Promise((resolve) => {
    sweepThread(threadId, graceMs, resolve).catch((cause: unknown) => {
      const name = cause instanceof Error ? cause.name : typeof cause;
      log(`thread sweep ${threadId}: failed (${name})`);
      resolve();
    });
  });

/** How long a swept orphaned `claude` gets between SIGTERM and SIGKILL. */
const SWEEP_TERM_GRACE_MS = 1_000;

/** Electron's utilityProcess adds `parentPort` (an EventEmitter) to `process`; plain Node has none. */
interface ClosablePort {
  once(event: "close", listener: () => void): unknown;
}

/**
 * At boot, before any turn: sweeps the leftovers of a previous server of this data dir, opens this
 * server's record, and kills the agent children if the desktop's port closes.
 */
export const openAgentPids = async (dataDir: string): Promise<void> => {
  // SIGTERM first: an orphaned `claude` may still be running Bash tool children or MCP servers, and
  // only a chance to exit lets it end them (A-M9); whatever is still that process after the grace
  // is SIGKILLed.
  const { store, swept } = await openPidRecord(dataDir, log, AGENT_PIDS_FILE, { termGraceMs: SWEEP_TERM_GRACE_MS });
  record = store;
  guard ??= makeAgentGuard(log);
  for (const pid of live.keys()) {
    void store.add(pid);
    guard.add(pid);
  }
  if (swept > 0) log(`agent sweep killed ${swept} recorded leftover(s)`);
  const port = (process as NodeJS.Process & { parentPort?: Partial<ClosablePort> }).parentPort;
  if (typeof port?.once === "function") {
    port.once("close", () => {
      void killChildrenAndExit();
    });
  }
};
