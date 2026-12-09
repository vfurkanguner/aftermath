/*
 * Hotfix 2026-12-09 (owner): every finished test closes everything it started, simulators
 * included. A simulator Aftermath booted used to stay up until the server stopped; a card's run
 * that opened one (and the server that ran for days) left it booted and idle.
 *
 * The device service now reaps, every `SIM_REAP_EVERY_MS`, in Aftermath's own simctl set only
 * (never the owner's default set):
 * - a session no Device tab watches (no stream attached) and no tool or input used for
 *   `SIM_IDLE_MS` ends (a live run's agent uses its device; a run that ended does not);
 * - a booted simulator that no live session owns (and that is not opening, booting or being
 *   deleted) for `SIM_IDLE_MS` is shut down: through its shutdown guard when this server booted it,
 *   else with `simctl --set <Aftermath's set> shutdown`.
 */

/** How long a simulator (or a session) may sit unused before it is ended. */
export const SIM_IDLE_MS = 10 * 60_000;
/** How often the device service looks. */
export const SIM_REAP_EVERY_MS = 60_000;

export interface SimView {
  /** `deviceKey("ios", udid)`. */
  readonly key: string;
  readonly udid: string;
  /** Booted (or booting) now. */
  readonly up: boolean;
  /** This server booted it (it has a shutdown guard). */
  readonly tracked: boolean;
  /** A live session holds it, or it is opening, booting or being deleted. */
  readonly owned: boolean;
}

/**
 * The simulators to shut down now. `since` (key → when it was first seen up and unowned) is
 * updated in place: an owned or down simulator is forgotten, so its clock starts again.
 */
export const simsToShutDown = (
  sims: ReadonlyArray<SimView>,
  since: Map<string, number>,
  now: number,
  idleMs: number = SIM_IDLE_MS,
): SimView[] => {
  const seen = new Set<string>();
  const out: SimView[] = [];
  for (const sim of sims) {
    seen.add(sim.key);
    if (!sim.up || sim.owned) {
      since.delete(sim.key);
      continue;
    }
    const from = since.get(sim.key) ?? now;
    since.set(sim.key, from);
    if (now - from >= idleMs) {
      out.push(sim);
      since.delete(sim.key);
    }
  }
  // A simulator no longer listed (deleted): forgotten.
  for (const key of [...since.keys()]) if (!seen.has(key)) since.delete(key);
  return out;
};

/** Whether a session has sat unused: no Device tab attached, no tool or input for `idleMs`. */
export const sessionIdle = (watched: boolean, lastActive: number, now: number, idleMs: number = SIM_IDLE_MS): boolean =>
  !watched && now - lastActive >= idleMs;
