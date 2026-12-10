import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
 * The e2e device lane's exclusive lock (`e2e/helpers/exclusive-lock.mjs`, taken by `e2e/run.mjs`
 * for as long as its device lane runs): `<dir>/device.lock/owner.json`, `<dir>` being
 * `AFTERMATH_E2E_LOCK_DIR`, else `defaultLaneLockDir()` (fixed per user). While a live process holds it,
 * the owner-chat device tools never boot, open, build or install (card 2026-12-08: they never
 * fight the test). An app the lane itself launched (this process descends from the holder) is
 * the test: it is not held back.
 */

const LOCK_NAME = "device";
const MAX_ANCESTORS = 32;
const PS = "/bin/ps";

export interface LaneHolder {
  readonly pid: number;
  /** When it took the lock (ISO), when the record says. */
  readonly since: string | null;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

const parentOf = (pid: number): number | null => {
  const r = spawnSync(PS, ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
  const ppid = Number(String(r.stdout ?? "").trim());
  return r.status === 0 && Number.isInteger(ppid) && ppid > 0 ? ppid : null;
};

/** Whether `pid` is this process or one of its ancestors. */
const isAncestor = (pid: number, parent: (pid: number) => number | null = parentOf): boolean => {
  let p: number | null = process.pid;
  for (let i = 0; p !== null && p > 1 && i < MAX_ANCESTORS; i += 1) {
    if (p === pid) return true;
    p = parent(p);
  }
  return false;
};

/**
 * The lock folder when `AFTERMATH_E2E_LOCK_DIR` is unset: `/tmp/aftermath-e2e-locks-<uid>`, the
 * same as `defaultLockDir` in `e2e/helpers/exclusive-lock.mjs`. Not `os.tmpdir()`: it follows
 * `$TMPDIR`, which differs between the GUI-launched server and a sandboxed agent shell that runs
 * `e2e/run.mjs`, and then this server would never see the lane's lock.
 */
export const defaultLaneLockDir = (platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): string =>
  platform === "win32" || uid === undefined ? join(tmpdir(), "aftermath-e2e-locks") : `/tmp/aftermath-e2e-locks-${uid}`;

export const laneLockFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(env.AFTERMATH_E2E_LOCK_DIR || defaultLaneLockDir(), `${LOCK_NAME}.lock`, "owner.json");

/** The live process holding the device lane now, or null (no lock, a stale one, or our own lane). */
export const deviceLaneHolder = (file: string = laneLockFile(), parent?: (pid: number) => number | null): LaneHolder | null => {
  let owner: { pid?: unknown; since?: unknown };
  try {
    owner = JSON.parse(readFileSync(file, "utf8")) as typeof owner;
  } catch {
    return null;
  }
  if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid) || owner.pid <= 0) return null;
  if (!alive(owner.pid) || isAncestor(owner.pid, parent)) return null;
  return { pid: owner.pid, since: typeof owner.since === "string" ? owner.since : null };
};
