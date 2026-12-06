/*
 * Self-update (owner decision 2026-12-06): the pure "should the app rebuild and restart itself
 * now" decision. The app updates when its source repo's checked-out HEAD differs from the commit
 * it was packaged from, and the board has had no live card run (agent, review or test turn) and
 * no merge in flight for at least `IDLE_MS`. A commit that failed to build, or whose new app
 * never reported healthy, is never tried again.
 */

/** The board must have been idle this long before the app restarts itself. */
export const IDLE_MS = 2 * 60_000;

export interface UpdateInputs {
  /** The repo's checked-out HEAD; null when it could not be read. */
  readonly headSha: string | null;
  /** The commit the running app was packaged from; null in a dev run. */
  readonly buildSha: string | null;
  /** Card runs going now (agent, review or test turns, in the undo window or stopping), plus chat turns. */
  readonly liveRuns: number;
  readonly mergeInFlight: boolean;
  /** When the board last became idle (ms); null while it is busy. */
  readonly idleSince: number | null;
  readonly badShas: ReadonlySet<string>;
  readonly nowMs: number;
}

export type UpdateDecision =
  | { readonly kind: "off" }
  | { readonly kind: "up-to-date" }
  | { readonly kind: "bad-sha"; readonly sha: string }
  | { readonly kind: "busy"; readonly sha: string }
  | { readonly kind: "wait-idle"; readonly sha: string; readonly retryInMs: number }
  | { readonly kind: "update"; readonly sha: string };

export const shouldUpdate = (i: UpdateInputs): UpdateDecision => {
  if (i.headSha === null || i.buildSha === null) return { kind: "off" };
  if (i.headSha === i.buildSha) return { kind: "up-to-date" };
  const sha = i.headSha;
  if (i.badShas.has(sha)) return { kind: "bad-sha", sha };
  if (i.liveRuns > 0 || i.mergeInFlight || i.idleSince === null) return { kind: "busy", sha };
  const idleFor = i.nowMs - i.idleSince;
  if (idleFor < IDLE_MS) return { kind: "wait-idle", sha, retryInMs: IDLE_MS - idleFor };
  return { kind: "update", sha };
};

/** The idle clock: reset while busy, started at the first idle sample, kept while idle. */
export const nextIdleSince = (prev: number | null, busy: boolean, nowMs: number): number | null =>
  busy ? null : (prev ?? nowMs);

/** The bad-shas file: one sha per line; blank lines and junk ignored. */
export const parseBadShas = (text: string): Set<string> =>
  new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[0-9a-f]{40}$/.test(l)),
  );

/** The last `maxLines` lines of a build log (a failure card's body). */
export const tailLines = (text: string, maxLines: number): string => {
  const lines = text.replace(/\s+$/, "").split("\n");
  return lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
};
