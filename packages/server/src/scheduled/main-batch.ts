import { MAIN_BATCH_HOURS_DEFAULT } from "@aftermath/contracts";
import { Effect } from "effect";
import type { MainRedMerge } from "../kanban/main-red.js";

/*
 * The main batch (2026-12-13, owner): cards run only the e2e tests their change affects, so the whole
 * suite (~850 tests, ~70 min, one slot) runs on main instead, once for several merges, as a merge
 * queue batches them. A batch is every merge into main since the last whole-suite run there. It
 * starts as soon as no test run is queued (the slots are idle), and (harness 2026-12-14: the queue
 * is never idle, so it never ran) while the queue is busy at least every `mainBatchHours` hours (the
 * project's test setting, default `MAIN_BATCH_HOURS_DEFAULT`). A failed batch is bisected: the failing specs, plus each probed merge's own affected
 * tests, run at merge commits (oldest first, binary search) to name the merge that broke main.
 * Nothing is reverted; the "main is red" card names the merge and its card.
 */

export const MAIN_BATCH_INTERVAL_MS = MAIN_BATCH_HOURS_DEFAULT * 3_600_000;

export interface BatchState {
  /** Main's head now. */
  readonly head: string;
  /** The sha the last whole-suite run on main ran at (null: none yet). */
  readonly lastSha: string | null;
  /** When it started (ms; null: none yet). */
  readonly lastAtMs: number | null;
  /** Merges into main since `lastSha` (first parent). */
  readonly merges: number;
  readonly nowMs: number;
  /** Test runs waiting for a slot now (`KanbanEngine.testRunsQueued`). */
  readonly testRunsQueued: number;
  /** The busy queue's interval (the project's `mainBatchHours`); default `MAIN_BATCH_INTERVAL_MS`. */
  readonly intervalMs?: number;
}

/**
 * Whether main's batch is due: main moved by at least one merge since the last whole-suite run, and
 * either the interval passed since that run or no test run is queued. With no run recorded yet, the
 * first batch waits for a merge to be seen (the caller records the head as the start).
 */
export const batchDue = (s: BatchState): boolean => {
  if (s.lastSha === null || s.lastSha === s.head || s.merges <= 0) return false;
  const interval = s.intervalMs ?? MAIN_BATCH_INTERVAL_MS;
  const elapsed = s.lastAtMs === null || s.nowMs - s.lastAtMs >= interval;
  return elapsed || s.testRunsQueued === 0;
};

/** A probe's answer at one merge commit: its tests failed (red), passed (green), or could not tell. */
export type ProbeResult = "red" | "green" | "error";

export type BisectResult =
  /** The first merge whose commit is red (its first parent green, or the batch's start). */
  | { readonly kind: "found"; readonly merge: MainRedMerge; readonly probes: number }
  /** A probe could not run: the culprit is not named (the merges stay the likely culprits). */
  | { readonly kind: "unknown"; readonly reason: string; readonly probes: number };

/**
 * The merge that broke main among `merges` (oldest first): the batch's start is green. The newest
 * merge is probed first: the batch's failure must show up there in a probe run too, else the
 * bisection could only blame the newest merge for a flake, a test the probe does not run, or a
 * commit after it (review 2026-12-13), so it reports `unknown`. Then a binary search with `probe`
 * on merge commits: at most 1 + ⌈log2 n⌉ probes. A probe that errors stops the search (never
 * guesses). `truncated`: the list is not every merge since the green start (git's cap), so its
 * oldest merge's parent is not known green: `unknown`, no probe.
 */
export const bisectMerges = <E, R>(
  merges: ReadonlyArray<MainRedMerge>,
  probe: (merge: MainRedMerge) => Effect.Effect<ProbeResult, E, R>,
  options: { readonly truncated?: boolean } = {},
): Effect.Effect<BisectResult, E, R> =>
  Effect.gen(function* () {
    if (merges.length === 0) return { kind: "unknown", reason: "no merge since the last whole-suite run", probes: 0 } as const;
    if (options.truncated === true)
      return { kind: "unknown", reason: `more than ${merges.length} merges since main was last green`, probes: 0 } as const;
    // lo: the last index known green (-1: the batch's start); hi: the first index known red.
    let lo = -1;
    let hi = merges.length - 1;
    const newest = merges[hi]!;
    let probes = 1;
    const confirmed = yield* probe(newest);
    if (confirmed === "error") return { kind: "unknown", reason: `the run at ${newest.sha.slice(0, 10)} could not finish`, probes } as const;
    if (confirmed === "green")
      return {
        kind: "unknown",
        reason: `the failing tests pass at the newest merge ${newest.sha.slice(0, 10)} in a probe run (a flaky test, or a commit after it)`,
        probes,
      } as const;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const merge = merges[mid]!;
      probes += 1;
      const r = yield* probe(merge);
      if (r === "error") return { kind: "unknown", reason: `the run at ${merge.sha.slice(0, 10)} could not finish`, probes } as const;
      if (r === "red") hi = mid;
      else lo = mid;
    }
    return { kind: "found", merge: merges[hi]!, probes } as const;
  });

/**
 * A probe run's answer for the batch's failure: red only when one of the batch's failing specs
 * failed in it. A failure elsewhere (the merge's own affected tests) is not this failure: green,
 * unless failures were left out of the list (then it cannot tell: error).
 */
export const probeResultOf = (
  result:
    | { readonly kind: "passed" }
    | { readonly kind: "failed"; readonly failures: ReadonlyArray<{ readonly name: string }>; readonly failuresOmitted: number }
    | { readonly kind: "error" },
  specs: ReadonlyArray<string>,
): ProbeResult => {
  if (result.kind === "passed") return "green";
  if (result.kind === "error") return "error";
  const wanted = new Set(specs.map(specKey));
  if (result.failures.some((f) => wanted.has(specKey((f.name.split(" › ")[0] ?? f.name).trim())))) return "red";
  return result.failuresOmitted > 0 ? "error" : "green";
};

/** A spec's name without its `e2e/` folder (reports name it either way). */
const specKey = (spec: string): string => spec.replace(/^\.\//, "").replace(/^e2e\//, "");

/** The bisection's line in the "main is red" card (exact copy). */
export const culpritLine = (merge: MainRedMerge, card: { readonly id: string; readonly title: string } | null): string =>
  `Bisected: the merge that broke main is ${merge.sha.slice(0, 10)} ${merge.subject}${card === null ? "" : ` (card “${card.title}”, ${card.id})`}. Nothing was reverted.`;

/** The activity line on the culprit's card (exact copy). */
export const culpritCardLine = (sha: string): string =>
  `Main's whole-suite batch bisected a failure on main to this card's merge (${sha.slice(0, 10)}): see the "main is red" card.`;
