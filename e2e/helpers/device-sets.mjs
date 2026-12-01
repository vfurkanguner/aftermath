// Phase 12's fixture device sets: one `simctl --set` dir per fixture simulator, under the OS temp
// dir as `aftermath-p12-devices-XXXXXX`, holding the creating process's pid in `owner.pid`.
// Plain ESM so that both `e2e/run.mjs` (its preflight) and `e2e/helpers/phase12.ts` (its
// `beforeAll`) sweep with one definition.
//
// A set is stale when its creator is gone (a worker killed by SIGKILL never reaches `afterAll`),
// or when it has no owner file and is older than a minute (one being created right now has none
// for a moment). A stale set's devices are shut down and deleted (`simctl --set <dir> shutdown
// all`, `delete all`), then the dir is removed. A set whose creator is alive (another session's
// run) is kept. Anything that is not a real directory directly under the temp dir with the exact
// name shape (a symlink above all) is refused: never followed, never handed to simctl, never
// removed.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export const DEVICE_SET_PREFIX = "aftermath-p12-devices-";
/** `mkdtemp`'s six random characters after the prefix. */
const SET_NAME = /^aftermath-p12-devices-[A-Za-z0-9]{6}$/;
export const OWNER_FILE = "owner.pid";
const OWNERLESS_GRACE_MS = 60_000;
const SIMCTL_TIMEOUT_MS = 60_000;

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/** True only for a real (not symlinked) directory directly under the temp dir, named like a set. */
export function isOwnedSetPath(set) {
  if (dirname(set) !== tmpdir() || !SET_NAME.test(basename(set))) return false;
  let stat;
  try {
    stat = lstatSync(set);
  } catch {
    return false;
  }
  return stat.isDirectory() && !stat.isSymbolicLink();
}

/**
 * Task 5b: a fixture dir may also hold an app's data dir, whose own private simctl set
 * (`<dataDir>/simulators`, the app's production set) sits at one of these paths below it: the
 * dev launch's `data/`, or the packaged launch's `home/Library/Application Support/Aftermath/`.
 */
export const NESTED_SETS = ["data/simulators", "home/Library/Application Support/Aftermath/simulators"];

/** `rel` below `root` is a real directory, and no component on the way is a symlink (review M6). */
const realDirUnder = (root, rel) => {
  let at = root;
  for (const part of rel.split("/")) {
    at = join(at, part);
    try {
      const s = lstatSync(at);
      if (s.isSymbolicLink() || !s.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
};

/** Shuts down and deletes every device of a set (and of its nested app sets), then removes it. Refuses anything not a set. */
export function destroySet(set) {
  if (!isOwnedSetPath(set)) throw new Error(`refusing to touch ${basename(set)}: not a phase 12 device set (or a symlink)`);
  const sets = [set, ...NESTED_SETS.filter((p) => realDirUnder(set, p)).map((p) => join(set, p))];
  for (const s of sets) {
    for (const step of ["shutdown", "delete"]) {
      spawnSync("/usr/bin/xcrun", ["simctl", "--set", s, step, "all"], { stdio: "ignore", timeout: SIMCTL_TIMEOUT_MS });
    }
  }
  rmSync(set, { recursive: true, force: true });
}

/** Sweeps stale sets; returns how many were swept, kept (live creator) and refused (not a set). */
export function sweepStaleDeviceSets() {
  const result = { swept: 0, kept: 0, refused: 0 };
  if (process.platform !== "darwin") return result;
  for (const entry of readdirSync(tmpdir())) {
    if (!entry.startsWith(DEVICE_SET_PREFIX)) continue;
    const set = join(tmpdir(), entry);
    if (!isOwnedSetPath(set)) {
      result.refused += 1;
      continue;
    }
    const ownerFile = join(set, OWNER_FILE);
    let stale;
    if (existsSync(ownerFile) && !lstatSync(ownerFile).isSymbolicLink()) {
      const pid = Number(readFileSync(ownerFile, "utf8").trim());
      stale = !(Number.isInteger(pid) && pid > 0 && pidAlive(pid));
    } else {
      stale = Date.now() - lstatSync(set).mtimeMs > OWNERLESS_GRACE_MS;
    }
    if (stale) {
      destroySet(set);
      result.swept += 1;
    } else {
      result.kept += 1;
    }
  }
  return result;
}
