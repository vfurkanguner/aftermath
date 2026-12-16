// A named exclusive lock across e2e runs on this machine (the board runs up to 3 at once, each in
// its own card worktree). Only what truly cannot run twice takes one: the device lane (real
// simulators and emulators, owner rule 2026-12-01: one device test at a time). Everything else in
// a run is already its own (temp HOME, data dir, Electron user-data dir, ports, Bonjour type,
// output dirs), so a run waits only where it needs the named thing, never as a whole.
//
// The lock is a directory `<dir>/<name>.lock` (mkdir is atomic) holding `owner.json`
// (`{ pid, started, name, since }`, `started`: the owner process's start time from `ps`). A lock
// whose owner process is gone is stale and taken over: a run ended by a signal (the board's
// SIGTERM on a timeout or a cancel, a SIGKILL) never reaches its `exit` handler, so its lock stays
// until then. Gone means: no process with that pid, or one that started at another time (the pid
// was reused). A wait has a limit (`AFTERMATH_E2E_LOCK_TIMEOUT_MIN`, default 120): past it the
// lane fails saying who holds the lock, never hangs the run. `<dir>` is `AFTERMATH_E2E_LOCK_DIR`,
// else `defaultLockDir()`: `/tmp/aftermath-e2e-locks-<uid>`, a fixed per-user path. Not `os.tmpdir()`:
// that follows `$TMPDIR`, which differs between the GUI-launched server (`/var/folders/…/T`) and a
// sandboxed agent shell (`/tmp/claude-…`), so the server's device tools would not see the lane's
// lock. The server's `device/lane-lock.ts` resolves the same path.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The lock folder when `AFTERMATH_E2E_LOCK_DIR` is unset: per user, independent of `$TMPDIR`. */
export const defaultLockDir = (platform = process.platform, uid = process.getuid?.()) =>
  platform === "win32" || uid === undefined ? join(tmpdir(), "aftermath-e2e-locks") : `/tmp/aftermath-e2e-locks-${uid}`;

export const LOCK_DIR_ENV = "AFTERMATH_E2E_LOCK_DIR";
export const LOCK_TIMEOUT_ENV = "AFTERMATH_E2E_LOCK_TIMEOUT_MIN";
const LOCK_TIMEOUT_MIN_DEFAULT = 120;
const POLL_MS = 500;
/** `ps`'s `lstart` has whole seconds: a start time this close is the same process. */
const SAME_START_MS = 2_000;
/** A lock with no owner record this long after it was made: its maker died between the two steps. */
const UNOWNED_STALE_MS = 10_000;
const NAME = /^[a-z][a-z0-9-]{0,40}$/;

export const lockDir = () => process.env[LOCK_DIR_ENV] || defaultLockDir();
const pathOf = (name, dir) => join(dir, `${name}.lock`);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it is someone else's.
    return e?.code === "EPERM";
  }
};

/** When process `pid` started (epoch ms, from `ps`), or null when `ps` cannot say. */
export function processStart(pid) {
  const r = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const at = Date.parse(r.stdout.trim());
  return Number.isFinite(at) ? at : null;
}

/** The owner still runs: its pid is alive and, when its start was recorded, started then. */
function ownerAlive(owner, startOf = processStart) {
  if (!alive(owner.pid)) return false;
  if (typeof owner.started !== "number") return true;
  const now = startOf(owner.pid);
  // `ps` cannot say: the pid alone decides (alive).
  return now === null || Math.abs(now - owner.started) <= SAME_START_MS;
}

/** The lock's owner, or null when the lock is absent or unreadable (being written). */
function ownerOf(path) {
  try {
    const o = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
    return typeof o.pid === "number" ? o : null;
  } catch {
    return null;
  }
}

/** One try: true when this process holds `name` now. A stale lock (owner gone) is taken over. */
/** `startOf`: a process's start time (a test seam; default `ps`). */
export function tryAcquire(name, { dir = lockDir(), pid = process.pid, startOf = processStart } = {}) {
  if (!NAME.test(name)) throw new Error(`bad lock name ${JSON.stringify(name)}`);
  mkdirSync(dir, { recursive: true });
  const path = pathOf(name, dir);
  try {
    mkdirSync(path);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    const owner = ownerOf(path);
    if (owner?.pid === pid) return true;
    if (!stale(path, owner, startOf)) return false;
    return takeOver(path, name, pid, startOf);
  }
  writeOwner(path, name, pid);
  return true;
}

const writeOwner = (path, name, pid) =>
  writeFileSync(
    join(path, "owner.json"),
    JSON.stringify({ pid, started: processStart(pid), name, since: new Date().toISOString() }),
  );

/** Older than this (in ms since it was made): a directory no live process is still writing. */
const olderThan = (path, ms) => {
  const made = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  return made !== undefined && Date.now() - made >= ms;
};

/** A lock nobody holds: its owner is gone, or it never got an owner and is not being made. */
const stale = (path, owner, startOf) =>
  owner === null ? olderThan(path, UNOWNED_STALE_MS) : !ownerAlive(owner, startOf);

/**
 * Takes over a stale lock, one contender at a time (review finding 3): two processes that both saw
 * the dead owner must not both remove-and-recreate it (the later one would remove the earlier
 * one's fresh lock, and both would hold it). The takeover itself is a lock (`<name>.lock.takeover`,
 * made by mkdir): its holder checks again that the lock is still the stale one, replaces it, and
 * writes its owner before letting go. A contender without it gets false and tries again later. A
 * takeover left by a process that died inside it is stale after `UNOWNED_STALE_MS`.
 */
function takeOver(path, name, pid, startOf) {
  const guard = `${path}.takeover`;
  try {
    mkdirSync(guard);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    if (olderThan(guard, UNOWNED_STALE_MS)) rmSync(guard, { recursive: true, force: true });
    return false;
  }
  try {
    // Still the stale lock? Another contender may have replaced it before this one got the guard.
    const now = statSync(path, { throwIfNoEntry: false });
    if (now !== undefined && !stale(path, ownerOf(path), startOf)) return false;
    rmSync(path, { recursive: true, force: true });
    try {
      mkdirSync(path);
    } catch {
      return false;
    }
    writeOwner(path, name, pid);
    return true;
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
}

/**
 * Harness 2026-12-16: how often a wait says it is still waiting. The board stops a suite runner
 * with no output and no CPU use for its silence limit (`suiteIdleMin`, default 10 min) as hung; a
 * wait for the device lock (another card's device lane, often longer than that) is both, so it
 * must speak well within the limit.
 */
export const WAIT_HEARTBEAT_MS = 60_000;

/**
 * Blocks until this process holds `name`; returns how long it waited (ms). `onWait(owner)` is
 * called once, when it has to wait; `onStillWaiting(owner, waitedMs)` every `heartbeatMs` after
 * that while it still waits (so the run is never silent through a long wait).
 */
export function acquireSync(
  name,
  {
    dir = lockDir(),
    onWait = () => {},
    onStillWaiting = () => {},
    pollMs = POLL_MS,
    heartbeatMs = WAIT_HEARTBEAT_MS,
    timeoutMs = lockTimeoutMs(),
  } = {},
) {
  const started = Date.now();
  let told = false;
  let toldAt = started;
  while (!tryAcquire(name, { dir })) {
    if (!told) {
      told = true;
      toldAt = Date.now();
      onWait(ownerOf(pathOf(name, dir)));
    } else if (Date.now() - toldAt >= heartbeatMs) {
      toldAt = Date.now();
      onStillWaiting(ownerOf(pathOf(name, dir)), toldAt - started);
    }
    if (Date.now() - started >= timeoutMs) {
      const owner = ownerOf(pathOf(name, dir));
      throw new LockTimeout(
        `the ${name} lock was not free after ${Math.round(timeoutMs / 60_000)} min (held by pid ${owner?.pid ?? "?"} since ${owner?.since ?? "?"}; ${pathOf(name, dir)})`,
      );
    }
    sleepSync(pollMs);
  }
  // Given back on a normal exit. A run ended by a signal never gets here: its lock is stale once
  // its process is gone (`ownerAlive`), and the next run takes it over.
  process.once("exit", () => release(name, { dir }));
  return Date.now() - started;
}

export class LockTimeout extends Error {}

/** A wait's limit (`AFTERMATH_E2E_LOCK_TIMEOUT_MIN`, default 120 min), ms. */
export const lockTimeoutMs = () => {
  const min = Number(process.env[LOCK_TIMEOUT_ENV] ?? "");
  return (Number.isFinite(min) && min > 0 ? min : LOCK_TIMEOUT_MIN_DEFAULT) * 60_000;
};

/** Gives `name` back if this process holds it. */
export function release(name, { dir = lockDir(), pid = process.pid } = {}) {
  const path = pathOf(name, dir);
  if (ownerOf(path)?.pid === pid) rmSync(path, { recursive: true, force: true });
}
