import { type FindingRound, REVIEW_SEVERITIES, type ReviewFinding } from "@aftermath/contracts";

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
