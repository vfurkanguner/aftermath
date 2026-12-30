import { type ChildProcess, spawn } from "node:child_process";
import { powerSaveBlocker } from "electron";

/*
 * Keeping the Mac from sleeping while agents work. The server decides when (Settings ›
 * Power: always, while working, or off) and says so with `keep-awake`; this holds at most one
 * of each:
 *   - `caffeinate -dims -w <our pid>`: no display sleep (-d, which also holds off the screen
 *     saver: without it the screen went to the screen saver while agents worked, so the setting
 *     looked broken), no idle sleep (-i), no disk idle (-m), and no system sleep
 *     on AC power (-s), which is what keeps a plugged-in Mac running with its lid closed. Electron's
 *     `powerSaveBlocker` only has the idle-sleep assertion (`NoIdleSleepAssertion`), which macOS
 *     ignores on a lid close, so the setting looked like it did nothing. `-w` ends the assertion
 *     with this process, a crash included: the Mac can never be left unable to sleep.
 *   - Electron's `prevent-app-suspension` blocker, which also keeps App Nap off.
 * Linux: `systemd-inhibit` holds idle, sleep and the lid switch while a `tail` watches our pid, so it
 * too ends with this process; the blocker below is all there is where systemd is not. Windows: the
 * blocker keeps the display on as well.
 * On battery a closed lid or a near-empty battery still sleeps
 * (macOS does not let an app stop that).
 */

const HOLDERS: Partial<Record<NodeJS.Platform, (pid: string) => [string, ...string[]]>> = {
  darwin: (pid) => ["/usr/bin/caffeinate", "-dims", "-w", pid],
  linux: (pid) => [
    "systemd-inhibit",
    "--what=idle:sleep:handle-lid-switch",
    "--who=Aftermath",
    "--why=Agents are working",
    "--mode=block",
    "tail",
    `--pid=${pid}`,
    "-f",
    "/dev/null",
  ],
};
/** On a Mac `caffeinate -d` keeps the display on; elsewhere the blocker does. */
const BLOCKER = process.platform === "darwin" ? "prevent-app-suspension" : "prevent-display-sleep";

let blocker: number | null = null;
let caffeinate: ChildProcess | null = null;

const startCaffeinate = (): void => {
  const holder = HOLDERS[process.platform];
  if (holder === undefined || caffeinate !== null) return;
  const [command, ...args] = holder(String(process.pid));
  const child = spawn(command, args, { stdio: "ignore" });
  // Forgotten once gone (killed, or failed to start), so the next request starts a new one.
  const forget = () => {
    if (caffeinate === child) caffeinate = null;
  };
  child.once("exit", forget);
  child.once("error", (err) => {
    console.error(`[desktop] keep-awake: ${command} failed: ${err.message}`);
    forget();
  });
  child.unref();
  caffeinate = child;
};

const stopCaffeinate = (): void => {
  const child = caffeinate;
  caffeinate = null;
  if (child !== null && child.exitCode === null && child.signalCode === null) child.kill();
};

/** Starts or stops the blockers; a repeated request is a no-op (a dead `caffeinate` is restarted). */
export const setKeepAwake = (on: boolean): void => {
  if (on) {
    if (blocker === null) blocker = powerSaveBlocker.start(BLOCKER);
    startCaffeinate();
  } else {
    if (blocker !== null && powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
    blocker = null;
    stopCaffeinate();
  }
};

/**
 * Hidden test windows: held for the whole run whatever the server says, because it also keeps
 * App Nap off a hidden, unfocused app (which `caffeinate` does not stop and perf runs measure).
 */
let pinned = false;
export const pinKeepAwake = (): void => {
  pinned = true;
  setKeepAwake(true);
};

/** The server's word, unless a test run pinned the blocker on. */
export const serverKeepAwake = (on: boolean): void => {
  if (!pinned) setKeepAwake(on);
};
