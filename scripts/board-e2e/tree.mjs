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

/** `pid` and every process under it now, deepest first (one `ps` snapshot). */
export function treeOf(pid) {
  if (pid === undefined || pid === null) return [];
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  return [...descendantsOf(pid, parsePs(ps.stdout)), pid];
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
