import type { ScmPrCheck } from "@aftermath/contracts";
import type { StoredPull, StoredPulls } from "../db/thread-pulls.js";

/* How a thread's pull requests stand, and when they may merge (pure). */

/** What GitHub says of one. */
export interface Standing {
  /** `OPEN`, `MERGED` or `CLOSED`. */
  readonly state: string;
  readonly headSha: string;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN` (GitHub still works it out). */
  readonly mergeable: string;
  /** Its checks aside, the repository's rules hold it back (a review is missing). */
  readonly blocked: boolean;
  readonly mergedAt: number | null;
  readonly checks: ReadonlyArray<ScmPrCheck>;
}

/** A repository has no checks when none showed up this long after the push. */
export const CHECKS_SHOW_UP_MS = 2 * 60_000;
/** Checks do not show up all at once: the ones there may have passed before the others are listed. */
export const CHECKS_SETTLE_MS = 60_000;
/** Whether what is there now is all that comes, this long after the push. */
export const checksSettled = (count: number, sinceMs: number): boolean => sinceMs >= (count === 0 ? CHECKS_SHOW_UP_MS : CHECKS_SETTLE_MS);

export const viewOf = (p: StoredPull, s: Standing, now: number): StoredPull => {
  if (s.state === "MERGED") return { ...p, state: "merged", note: "", fixing: false, mergedAt: s.mergedAt ?? now };
  if (s.state === "CLOSED") return { ...p, state: "closed", note: "", fixing: false };
  // A push GitHub has not taken in yet: its checks are still the older commit's.
  if (s.headSha !== p.sha && now - p.pushedAt < CHECKS_SHOW_UP_MS) return p;
  const failed = s.checks.filter((c) => c.state === "failed");
  const passed = s.checks.filter((c) => c.state === "passed" || c.state === "skipped").length;
  const run = failed.find((c) => c.runId !== undefined);
  const { look, ...rest } = p;
  const next = {
    ...rest,
    // Someone else's push to the branch counts too.
    head: s.headSha === "" ? p.sha : s.headSha,
    passed,
    total: s.checks.length,
    note: "",
    run: run?.runId === undefined ? null : { id: run.runId, job: run.jobId ?? null },
  };
  if (s.mergeable === "CONFLICTING") return { ...next, state: "conflict", note: p.state === "conflict" ? p.note : "" };
  if (failed.length > 0) return { ...next, state: "failed", note: failed[0]!.name };
  if (passed < s.checks.length || s.mergeable === "UNKNOWN") return { ...next, state: "checking" };
  // Someone else's push counts from when it is seen, so two looks have to find the same.
  const found = `${next.head}:${passed}`;
  if (!checksSettled(s.checks.length, now - p.pushedAt) || look !== found) return { ...next, state: "checking", look: found };
  // GitHub refused it or holds it in its queue: so it stays until the owner tries again, or it is merged.
  if (p.state === "stuck" || p.state === "queued") return { ...next, look: found, state: p.state, note: p.note };
  return { ...next, look: found, state: s.blocked ? "review" : "passed" };
};

const waiting = (pulls: ReadonlyArray<StoredPull>) => pulls.filter((p) => p.state !== "merged" && p.state !== "closed");

/** All that is left could merge. */
const ready = (pulls: ReadonlyArray<StoredPull>): boolean => {
  const left = waiting(pulls);
  return left.length > 0 && left.every((p) => p.state === "passed" && !p.fixing && !p.unpushed);
};

/** No check vouches for one, or the set is not whole any more: only the owner can say that the rest merge. */
export const needsOwner = (pulls: ReadonlyArray<StoredPull>): boolean =>
  ready(pulls) && (pulls.some((p) => p.state === "closed" || p.back !== null) || waiting(pulls).some((p) => p.total === 0));

export const mayMerge = (s: StoredPulls): boolean => ready(s.pulls) && (s.more ?? []).length === 0 && (s.agreed || (s.together && !needsOwner(s.pulls)));
