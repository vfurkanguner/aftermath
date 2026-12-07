// A named exclusive lock across e2e runs on this machine (the board runs up to 3 at once, each in
// its own card worktree). Only what truly cannot run twice takes one: the device lane (real
// simulators and emulators, owner rule 2026-12-01: one device test at a time). Everything else in
// a run is already its own (temp HOME, data dir, Electron user-data dir, ports, Bonjour type,
// output dirs), so a run waits only where it needs the named thing, never as a whole.
//
// The lock is a directory `<dir>/<name>.lock` (mkdir is atomic) holding `owner.json`
// (`{ pid, name, since }`). A lock whose owner process is gone (a SIGKILLed run) is stale: it is
// taken over. `<dir>` is `AFTERMATH_E2E_LOCK_DIR`, else `<tmpdir>/aftermath-e2e-locks`.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const LOCK_DIR_ENV = "AFTERMATH_E2E_LOCK_DIR";
const POLL_MS = 500;
/** A lock with no owner record this long after it was made: its maker died between the two steps. */
const UNOWNED_STALE_MS = 10_000;
const NAME = /^[a-z][a-z0-9-]{0,40}$/;

export const lockDir = () => process.env[LOCK_DIR_ENV] || join(tmpdir(), "aftermath-e2e-locks");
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
export function tryAcquire(name, { dir = lockDir(), pid = process.pid } = {}) {
  if (!NAME.test(name)) throw new Error(`bad lock name ${JSON.stringify(name)}`);
  mkdirSync(dir, { recursive: true });
  const path = pathOf(name, dir);
  try {
    mkdirSync(path);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    const owner = ownerOf(path);
    if (owner?.pid === pid) return true;
    if (!stale(path, owner)) return false;
    return takeOver(path, name, pid);
  }
  writeOwner(path, name, pid);
  return true;
}

const writeOwner = (path, name, pid) =>
  writeFileSync(join(path, "owner.json"), JSON.stringify({ pid, name, since: new Date().toISOString() }));

/** Older than this (in ms since it was made): a directory no live process is still writing. */
const olderThan = (path, ms) => {
  const made = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  return made !== undefined && Date.now() - made >= ms;
};

/** A lock nobody holds: its owner is gone, or it never got an owner and is not being made. */
const stale = (path, owner) => (owner === null ? olderThan(path, UNOWNED_STALE_MS) : !alive(owner.pid));

/**
 * Takes over a stale lock, one contender at a time (review finding 3): two processes that both saw
 * the dead owner must not both remove-and-recreate it (the later one would remove the earlier
 * one's fresh lock, and both would hold it). The takeover itself is a lock (`<name>.lock.takeover`,
 * made by mkdir): its holder checks again that the lock is still the stale one, replaces it, and
 * writes its owner before letting go. A contender without it gets false and tries again later. A
 * takeover left by a process that died inside it is stale after `UNOWNED_STALE_MS`.
 */
function takeOver(path, name, pid) {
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
    if (now !== undefined && !stale(path, ownerOf(path))) return false;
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
 * Blocks until this process holds `name`; returns how long it waited (ms). `onWait(owner)` is
 * called once, when it has to wait.
 */
export function acquireSync(name, { dir = lockDir(), onWait = () => {}, pollMs = POLL_MS } = {}) {
  const started = Date.now();
  let told = false;
  while (!tryAcquire(name, { dir })) {
    if (!told) {
      told = true;
      onWait(ownerOf(pathOf(name, dir)));
    }
    sleepSync(pollMs);
  }
  // Given back however this process ends (a normal exit; a signal ends it through `exit` in run.mjs).
  process.once("exit", () => release(name, { dir }));
  return Date.now() - started;
}

/** Gives `name` back if this process holds it. */
export function release(name, { dir = lockDir(), pid = process.pid } = {}) {
  const path = pathOf(name, dir);
  if (ownerOf(path)?.pid === pid) rmSync(path, { recursive: true, force: true });
}
