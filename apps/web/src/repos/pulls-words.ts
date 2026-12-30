import type { ThreadPull, ThreadPulls } from "@aftermath/contracts";
import { placeOf } from "@/scm/place-words";

/* What a thread's pull requests are called and how they stand, in words (pure). */

const upper = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const MIN_MS = 60_000;
export const all = (n: number): string => (n === 1 ? "The pull request" : n === 2 ? "Both" : `All ${n}`);
const are = (n: number): string => (n === 1 ? "is" : "are");
const names = (pulls: ReadonlyArray<ThreadPull>): string => listed(pulls.map((p) => p.name));
const listed = (all: ReadonlyArray<string>): string => {
  const [last, ...rest] = [...all].reverse();
  return rest.length === 0 ? (last ?? "") : `${rest.reverse().join(", ")} and ${last}`;
};

const merged = (p: ThreadPull): boolean => p.state === "merged";
const over = (p: ThreadPull): boolean => merged(p) || p.state === "closed";
/** Merged, and nobody has taken it back. */
const stands = (p: ThreadPull): boolean => merged(p) && p.back === null;

/** Whether another set can be opened: nothing is left of this one. */
export const isOver = (s: ThreadPulls | undefined): boolean => s === undefined || s.pulls.every((p) => over(p) && (p.back === null || p.back.merged));

/** The one that keeps the others from going on. */
const broken = (s: ThreadPulls): ThreadPull | undefined =>
  s.pulls.find((p) => p.state === "conflict") ?? s.pulls.find((p) => p.state === "failed") ?? s.pulls.find((p) => p.state === "stuck") ?? s.pulls.find((p) => p.state === "closed");

/** The sentence over the card. */
export const headline = (s: ThreadPulls): string => {
  const n = s.pulls.length;
  if (s.pulls.every(stands)) return `${all(n)} ${are(n)} merged.`;
  const back = s.pulls.filter((p) => p.back !== null);
  if (back.length > 0) return back.every((p) => p.back?.merged === true) ? `${names(back)} ${are(back.length)} taken back.` : `${names(back)} ${are(back.length)} being taken back.`;
  const went = s.pulls.filter(stands);
  const bad = broken(s);
  const start = went.length > 0 ? `${names(went)} ${are(went.length)} merged` : `${all(n)} ${are(n)} open`;
  if (bad === undefined) {
    if (s.more !== undefined && s.more.length > 0) return `${start}. ${listed(s.more)} changed too and ${s.more.length === 1 ? "has" : "have"} no pull request yet, so nothing merges.`;
    if (went.length > 0) return `${start}. The rest ${s.together ? "follows once it passes" : "is open"}.`;
    if (s.asks) return `${start}. ${n === 1 ? "No checks ran, so you say when it merges." : "Not every one has checks, so you say when they merge."}`;
    return s.together ? `${start}. They merge together when the checks pass.` : `${start}.`;
  }
  const nothing = s.together && went.length === 0 ? ", so nothing is merged yet" : "";
  const but = went.length > 0 ? ", but " : ". ";
  if (bad.state === "conflict") return `${start}${but}${bad.name} no longer fits. Someone else changed the same lines${nothing}.`;
  if (bad.state === "failed") return `${start}${went.length > 0 ? ", but a" : ". A"} check failed in ${bad.name}${nothing}.`;
  if (bad.state === "stuck") return `${start}${but}${upper(placeOf(bad.url))} did not merge ${bad.name}${nothing}.`;
  return `${start}${but}${bad.name} was closed on ${placeOf(bad.url)}${nothing}.`;
};

const later = (ms: number): string => {
  const min = Math.round(ms / MIN_MS);
  if (min < 1) return "Merged right after";
  if (min < 60) return `Merged ${min} minute${min === 1 ? "" : "s"} later`;
  const h = Math.round(min / 60);
  return `Merged ${h} hour${h === 1 ? "" : "s"} later`;
};

/** The quiet line under a pull request's name. */
export const standing = (p: ThreadPull, s: ThreadPulls): string => {
  if (p.back !== null) return p.back.merged ? `Taken back with #${p.back.number}` : `Taken back once #${p.back.number} merges`;
  if (p.fixing) return "Being fixed";
  switch (p.state) {
    case "merged": {
      const times = s.pulls.flatMap((x) => (merged(x) && x.mergedAt !== null ? [x.mergedAt] : []));
      const first = Math.min(...times);
      if (times.length < 2 || p.mergedAt === null) return s.pulls.length > 1 ? "Merged first" : "Merged";
      // At the same moment: the order they are listed in.
      const lead = s.pulls.find((x) => x.mergedAt === first);
      return lead === p ? "Merged first" : later(p.mergedAt - first);
    }
    case "closed":
      return `Closed on ${placeOf(p.url)}`;
    case "conflict":
      return p.note === "" ? "Someone else changed the same lines" : `Conflict in ${p.note}`;
    case "failed":
      return `Check failed: ${p.note}`;
    case "stuck":
      return p.note;
    default:
  }
  if (p.unpushed) return "The thread's newest changes are not in it";
  if (p.state === "checking") return p.total === 0 ? "Waits for its checks" : `${p.passed} of ${p.total} checks passed`;
  if (p.state === "review") return `Passed, waits for a review on ${placeOf(p.url)}`;
  if (p.state === "queued") return "In the merge queue";
  const others = s.pulls.filter((x) => x !== p && !over(x) && x.state !== "passed");
  const ok = p.total === 0 ? "Has no checks" : "Passed";
  return s.together && others.length > 0 ? `${ok}, waits for ${names(others)}` : ok;
};

/** Those that could be taken back: merged while another of the set cannot follow. */
export const canTakeBack = (s: ThreadPulls): ReadonlyArray<ThreadPull> => (broken(s) === undefined ? [] : s.pulls.filter(stands));

export const allMerged = (s: ThreadPulls): boolean => s.pulls.every(stands);
/** "Merge both", counting only what is left. */
export const mergeLabel = (s: ThreadPulls): string => {
  const left = s.pulls.filter((p) => !over(p));
  return left.length === 1 ? `Merge ${left[0]!.name}` : left.length === 2 ? "Merge both" : `Merge all ${left.length}`;
};
