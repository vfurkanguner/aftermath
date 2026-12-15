/*
 * The self-update loop's status lines that mean "a newer build is on main and the loop will move to
 * it" (`selfUpdateStatus` in the settings). The server writes them with these builders and the rail's
 * update tile recognizes them with `selfUpdatePending`, so rewording one keeps both sides in step.
 */

const sha7 = (sha: string): string => sha.slice(0, 7);

const WAITS = " waits for the board to be idle";
const BUILT_WAITS = " built; waits for the board to be idle";
const BUILDING = "Building ";
const RESTARTING = "Restarting into ";

/** The status lines of an update on its way: waiting for an idle board (built or not), building, restarting. */
export const selfUpdatePendingStatus = {
  waitsForIdle: (sha: string): string => `${sha7(sha)}${WAITS}`,
  builtWaitsForIdle: (sha: string): string => `${sha7(sha)}${BUILT_WAITS}`,
  building: (sha: string): string => `${BUILDING}${sha7(sha)}…`,
  restarting: (sha: string): string => `${RESTARTING}${sha7(sha)}…`,
} as const;

const SHA = "[0-9a-f]{1,40}";
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PENDING = new RegExp(
  `^(?:${SHA}${escape(WAITS)}|${SHA}${escape(BUILT_WAITS)}|${escape(BUILDING)}${SHA}…|${escape(RESTARTING)}${SHA}…)$`,
);

/** Whether a self-update status line is one of `selfUpdatePendingStatus`'s (a new build is coming). */
export const selfUpdatePending = (status: string): boolean => PENDING.test(status);
