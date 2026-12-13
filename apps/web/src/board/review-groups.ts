import {
  type FindingRound,
  type PreviousFindingCheck,
  type PreviousFindingStatus,
  REVIEW_SEVERITIES,
  type ReviewFinding,
  type ReviewSeverity,
} from "@aftermath/contracts";

/** A finding of the Review tab, with its round and the reviewer's number. */
export interface IndexedFinding {
  readonly finding: ReviewFinding;
  readonly round: FindingRound;
  /** 1-based, as the reviewer numbered them (the previous round's checks name these). */
  readonly n: number;
}

/** The findings by severity, most severe first, each group in the reviewer's order (UI 5). */
export const groupBySeverity = (findings: ReadonlyArray<ReviewFinding>, rounds: ReadonlyArray<FindingRound>) =>
  REVIEW_SEVERITIES.map((severity) => ({
    severity,
    items: findings
      .map((finding, i): IndexedFinding => ({ finding, round: rounds[i] ?? "new", n: i + 1 }))
      .filter((x) => x.finding.severity === severity),
  })).filter((g) => g.items.length > 0);

/** The findings most severe first, each severity in the reviewer's order (UI v2: one list). */
export const bySeverity = (findings: ReadonlyArray<ReviewFinding>, rounds: ReadonlyArray<FindingRound>): ReadonlyArray<IndexedFinding> =>
  groupBySeverity(findings, rounds).flatMap((g) => g.items);

const SEVERITY_WORD: Readonly<Record<ReviewSeverity, string>> = { blocker: "blocker", major: "major", minor: "minor", nit: "nit" };

/** The Findings heading's tally, most severe first: "1 major · 1 minor · 1 nit". */
export const severityTally = (findings: ReadonlyArray<ReviewFinding>): string =>
  REVIEW_SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${SEVERITY_WORD[s]}`)
    .join(" · ");

/**
 * The round a review belongs to (UI v2 "Round 2 of 5"), from the card's automatic rounds used:
 * a `changes` verdict spent the round it sent the card back on (`used`); any other review (an
 * approve, one running, one that errored) is the round after the ones spent. Never past `max`.
 */
export const reviewRound = (verdict: "approve" | "changes" | null, used: number, max: number): number => {
  const round = verdict === "changes" ? Math.max(used, 1) : used + 1;
  return Math.max(1, Math.min(round, Math.max(max, 1)));
};

/** One line of the previous round: its check, and the finding it names when that is known. */
export interface PreviousRow {
  readonly check: PreviousFindingCheck;
  readonly finding: ReviewFinding | null;
}

export const previousRows = (
  previous: ReadonlyArray<PreviousFindingCheck>,
  findings: ReadonlyArray<ReviewFinding> | undefined,
): ReadonlyArray<PreviousRow> => previous.map((check) => ({ check, finding: findings?.[check.finding - 1] ?? null }));

const STATUS_TALLY: Readonly<Record<PreviousFindingStatus, string>> = {
  fixed: "fixed",
  "not-fixed": "not fixed",
  "no-longer-applies": "no longer applies",
};

/** The Previous round heading's tally: "2 fixed", "1 fixed · 1 not fixed". */
export const previousTally = (previous: ReadonlyArray<PreviousFindingCheck>): string =>
  (["fixed", "not-fixed", "no-longer-applies"] as const)
    .map((s) => [s, previous.filter((p) => p.status === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${STATUS_TALLY[s]}`)
    .join(" · ");
