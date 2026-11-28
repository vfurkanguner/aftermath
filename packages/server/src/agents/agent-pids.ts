import type { AgentChild } from "@aftermath/agent-claude";
import { openPidRecord, type PidRecordStore } from "../terminal/pid-record.js";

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
 * - the server is SIGKILLed: no JS runs, the child is reparented to launchd, and the next server
 *   of this data dir sweeps it (the floor).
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

/** pid → spawn time for every agent child this server spawned that has not exited yet. */
const live = new Map<number, number>();
let record: PidRecordStore | undefined;

/**
 * The adapter's child hooks. A pid is in `live` only between its spawn and its `exit` event, and
 * Node reaps the child before that event: so while a pid is here it is still our child, never a
 * reused number.
 */
export const agentChildHooks = {
  onChildSpawned: ({ pid, spawnedAt }: AgentChild): void => {
    live.set(pid, spawnedAt);
    void record?.add(pid);
  },
  onChildExited: (pid: number): void => {
    live.delete(pid);
    record?.remove(pid);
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

/** The desktop went away: SIGTERM every live agent child, SIGKILL what is left after the grace, exit. */
const killChildrenAndExit = async (): Promise<void> => {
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

/** Electron's utilityProcess adds `parentPort` (an EventEmitter) to `process`; plain Node has none. */
interface ClosablePort {
  once(event: "close", listener: () => void): unknown;
}

/**
 * At boot, before any turn: sweeps the leftovers of a previous server of this data dir, opens this
 * server's record, and kills the agent children if the desktop's port closes.
 */
export const openAgentPids = async (dataDir: string): Promise<void> => {
  const { store, swept } = await openPidRecord(dataDir, log, AGENT_PIDS_FILE);
  record = store;
  for (const pid of live.keys()) void store.add(pid);
  if (swept > 0) log(`agent sweep killed ${swept} recorded leftover(s)`);
  const port = (process as NodeJS.Process & { parentPort?: Partial<ClosablePort> }).parentPort;
  if (typeof port?.once === "function") {
    port.once("close", () => {
      void killChildrenAndExit();
    });
  }
};
