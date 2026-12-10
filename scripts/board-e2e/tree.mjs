// Stops a child's whole process tree (e2e/run.mjs, Playwright, Electron) without giving it a
// process group of its own: the child stays in this run's group, so the board's stop (SIGTERM,
// then SIGKILL, to the group) reaches every process of it even when this script itself is killed.
import { spawnSync } from "node:child_process";

/** `ps -A -o pid=,ppid=` output → [pid, ppid] pairs. */
export const parsePs = (out) =>
  String(out ?? "")
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((p) => p.length === 2 && Number.isInteger(p[0]) && Number.isInteger(p[1]));

/** The descendants of `pid` in `pairs` ([pid, ppid]), deepest first (children die before parents). */
export function descendantsOf(pid, pairs) {
  const children = new Map();
  for (const [p, pp] of pairs) children.set(pp, [...(children.get(pp) ?? []), p]);
  const out = [];
  const walk = (p) => {
    for (const c of children.get(p) ?? []) {
      if (out.includes(c) || c === pid) continue;
      walk(c);
      out.push(c);
    }
  };
  walk(pid);
  return out;
}

const psAll = () => spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout;
const pgrepChildren = (pid) => spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout;

/** `pgrep -P` output → pids. */
const parsePids = (out) =>
  String(out ?? "")
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((p) => Number.isInteger(p) && p > 0);

/**
 * `pid` and every process under it now, deepest first (one `ps` snapshot). Where `ps` does not list
 * `pid` itself (a sandbox that hides the process table from `ps -A`), the tree is walked with
 * `pgrep -P`, child by child, so Playwright and Electron under run.mjs are still stopped.
 * `ps`/`pgrep`: the commands' output (tests pass fakes).
 */
export function treeOf(pid, { ps = psAll, pgrep = pgrepChildren } = {}) {
  if (pid === undefined || pid === null) return [];
  const pairs = parsePs(ps());
  if (pairs.some(([p]) => p === pid)) return [...descendantsOf(pid, pairs), pid];
  const out = [];
  const seen = new Set([pid]);
  const walk = (p) => {
    for (const c of parsePids(pgrep(p))) {
      if (seen.has(c)) continue;
      seen.add(c);
      walk(c);
      out.push(c);
    }
  };
  walk(pid);
  return [...out, pid];
}

/**
 * Signals these pids (best effort: any may be gone). Pass the list taken when the stop began: a
 * later snapshot misses a child its dead parent left to pid 1 (an Electron that ignored SIGTERM).
 */
export function signalPids(pids, signal) {
  for (const p of pids) {
    try {
      process.kill(p, signal);
    } catch {
      // Already gone.
    }
  }
}
