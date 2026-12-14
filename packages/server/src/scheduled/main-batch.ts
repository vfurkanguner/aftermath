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
  /**
   * Review 2026-12-14: the last attempt could not finish (`lastSha` is still the batch's start, and
   * `lastAtMs` that attempt's start): it is retried after the interval only, never at once when the
   * queue is idle (a suite that errors at once would run again on every tick).
   */
  readonly lastErrored?: boolean;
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
  return elapsed || (s.testRunsQueued === 0 && s.lastErrored !== true);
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
 *
 * Review 2026-12-14: only merges are listed, so a commit pushed straight to main sits between two of
 * them unprobed. Before a merge is named, its first parent (`MainRedMerge.parent`) must be the
 * commit known green (the previous merge, or `start` for the oldest); when it is not, that first
 * parent is probed too: red, main broke before the merge (a commit that is no merge): `unknown`.
 */
export const bisectMerges = <E, R>(
  merges: ReadonlyArray<MainRedMerge>,
  probe: (merge: MainRedMerge) => Effect.Effect<ProbeResult, E, R>,
  options: { readonly truncated?: boolean; readonly start?: string } = {},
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
    const found = merges[hi]!;
    const green = hi === 0 ? options.start : merges[hi - 1]!.sha;
    if (found.parent !== undefined && green !== undefined && found.parent !== green) {
      const parent = { sha: found.parent, subject: `the first parent of ${found.sha.slice(0, 10)}` };
      probes += 1;
      const r = yield* probe(parent);
      if (r === "error") return { kind: "unknown", reason: `the run at ${parent.sha.slice(0, 10)} could not finish`, probes } as const;
      if (r === "red")
        return {
          kind: "unknown",
          reason: `main was already red at ${parent.sha.slice(0, 10)}, before the merge ${found.sha.slice(0, 10)}: a commit that is not a merge broke it`,
          probes,
        } as const;
    }
    return { kind: "found", merge: found, probes } as const;
  });

export interface BisectScope {
  /** The merges to bisect, oldest first. */
  readonly merges: ReadonlyArray<MainRedMerge>;
  /** The commit known green for `specs` (the oldest merge's first parent should be it). */
  readonly start: string;
  /** The failing specs the probes look for. */
  readonly specs: ReadonlyArray<string>;
  /** The list is cut (git's cap): its oldest merge's parent is not known green. */
  readonly truncated: boolean;
}

/**
 * What a red batch bisects (review 2026-12-14). By default every merge since main's last green run,
 * for every failing spec. When main was already red at an earlier whole-suite run among those merges
 * (`previousRed`), the specs failing then were bisected then: only the specs new since are bisected,
 * over the merges after that run (it is green for them), so a second breakage is named, not the first
 * again. No new spec: the default (the same failure, the same culprit).
 */
export const bisectScope = (p: {
  /** Merges since main's last green run, newest first, at most `max + 1` (more: cut). */
  readonly merges: ReadonlyArray<MainRedMerge>;
  readonly green: string;
  readonly head: string;
  readonly specs: ReadonlyArray<string>;
  readonly previousRed: { readonly sha: string; readonly specs: ReadonlyArray<string> } | null;
  readonly max: number;
}): BisectScope => {
  const prev = p.previousRed;
  const at = prev === null || prev.sha === p.head ? -1 : p.merges.findIndex((m) => m.sha === prev.sha);
  if (prev !== null && at >= 0) {
    const old = new Set(prev.specs.map(specKey));
    const fresh = p.specs.filter((s) => !old.has(specKey(s)));
    if (fresh.length > 0) return { merges: [...p.merges.slice(0, at)].reverse(), start: prev.sha, specs: fresh, truncated: false };
  }
  return { merges: [...p.merges.slice(0, p.max)].reverse(), start: p.green, specs: p.specs, truncated: p.merges.length > p.max };
};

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
