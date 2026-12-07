import {
  type BoardCard,
  type CardReview as CardReviewData,
  type FindingRound,
  findingRounds,
  type PreviousFindingStatus,
  REVIEW_NO_VERDICT_COPY,
  type ReviewFinding,
  ROUNDS_EXHAUSTED_COPY,
} from "@aftermath/contracts";
import { RunLamp } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { openCardThread } from "@/data/board";

/*
 * The card drawer's "Review" section (pipeline): the newest review run's verdict, its summary and
 * findings, the error of a review that ended without a verdict, and the way into the reviewer's
 * own chat. Everything the reviewer wrote (summary, file, finding text) is agent output: it is
 * shown as plain text only (no markdown, no HTML, nothing that links or loads).
 */

const COPY = {
  title: "Review",
  approve: "Approved",
  changes: "Changes requested",
  error: "Review error",
  reviewing: "Reviewing…",
  openThread: "Open review thread",
  previous: "Previous findings",
  finding: "Finding",
  rounds: "Automatic rounds",
} as const;

/** "Needs you": a finding's state across rounds, beside its severity. */
export const ROUND_COPY: Record<FindingRound, string> = {
  new: "new",
  "not-fixed": "still not fixed",
};

/** Review convergence: how an anchored re-review checked each finding of the last `changes` verdict. */
const STATUS_COPY: Record<PreviousFindingStatus, string> = {
  fixed: "fixed",
  "not-fixed": "not fixed (still open)",
  "no-longer-applies": "no longer applies",
};

const location = (finding: ReviewFinding): string | null =>
  finding.file === undefined ? null : finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;

type Shown = "approve" | "changes" | "error" | "reviewing";

/**
 * Shown when the card has a review run. `card`: the live card (its badge says whether a review is
 * running or exhausted its rounds).
 */
export function CardReview({
  card,
  review,
  projectId,
  rounds = null,
}: {
  card: BoardCard;
  review: CardReviewData;
  projectId: string;
  /** Automatic rounds used and the limit (`2/3`); null: not shown. */
  rounds?: { readonly used: number; readonly max: number } | null;
}) {
  const report = review.report;
  const active = review.state === "pending" || review.state === "queued" || review.state === "running";
  const shown: Shown = report !== null ? report.verdict : active ? "reviewing" : "error";
  const exhausted = card.badge === "rounds-exhausted";
  const findingRound = report === null ? [] : findingRounds(report);
  return (
    <section data-testid="drawer-review" data-verdict={report?.verdict ?? shown} className="flex flex-col gap-1.5">
      <h4 className="text-xs font-medium text-text-muted">{COPY.title}</h4>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-text">
          {shown === "error" ? <RunLamp state="failed" aria-hidden="true" /> : shown === "reviewing" ? <RunLamp state="running" aria-hidden="true" /> : null}
          <span data-testid="drawer-review-result">
            {shown === "approve" ? COPY.approve : shown === "changes" ? COPY.changes : shown === "reviewing" ? COPY.reviewing : COPY.error}
          </span>
        </span>
        {rounds !== null && rounds.used > 0 ? (
          <span data-testid="drawer-review-rounds" className="font-mono text-[11px] text-text-muted">
            {`${COPY.rounds} ${rounds.used}/${rounds.max}`}
          </span>
        ) : null}
      </div>
      {report !== null ? (
        <p data-testid="drawer-review-summary" className="text-[12px] break-words whitespace-pre-wrap text-text">
          {report.summary}
        </p>
      ) : null}
      {report === null && !active ? (
        <p data-testid="drawer-review-error" className="text-[12px] break-words text-danger">
          {review.error ?? REVIEW_NO_VERDICT_COPY}
        </p>
      ) : null}
      {exhausted ? (
        <p data-testid="drawer-review-exhausted" className="text-[12px] text-text-muted">
          {ROUNDS_EXHAUSTED_COPY}
        </p>
      ) : null}
      {report?.previous !== undefined && report.previous.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-text-muted">{COPY.previous}</span>
          <ul data-testid="drawer-review-previous" className="flex flex-col gap-0.5">
            {report.previous.map((check) => (
              <li
                key={check.finding}
                data-testid="drawer-review-previous-check"
                data-status={check.status}
                className="text-[11px] break-words text-text-muted"
              >
                <span className="text-text">
                  {COPY.finding} {check.finding}: {STATUS_COPY[check.status]}
                </span>
                {check.note !== undefined ? <span> — {check.note}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report !== null && report.findings.length > 0 ? (
        <ol data-testid="drawer-review-findings" className="flex flex-col gap-2">
          {report.findings.map((finding, i) => {
            const loc = location(finding);
            const round = findingRound[i] ?? "new";
            return (
              <li
                key={i}
                data-testid="drawer-review-finding"
                data-severity={finding.severity}
                data-round={round}
                className="flex flex-col gap-0.5"
              >
                <span className="flex items-center gap-2 text-[11px] text-text-muted">
                  <span>{finding.severity}</span>
                  <span data-testid="drawer-review-finding-round" className={round === "not-fixed" ? "text-warn" : undefined}>
                    {ROUND_COPY[round]}
                  </span>
                  {loc !== null ? (
                    <span data-testid="drawer-review-finding-loc" className="font-mono break-all">
                      {loc}
                    </span>
                  ) : null}
                </span>
                <pre
                  data-testid="drawer-review-finding-text"
                  className="max-h-60 overflow-auto rounded-md bg-surface-2 px-2 py-1.5 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-text-muted"
                >
                  {finding.text}
                </pre>
              </li>
            );
          })}
        </ol>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {review.threadId !== null ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-review-open-thread"
            onClick={() => {
              if (review.threadId !== null) openCardThread(review.threadId, projectId);
            }}
          >
            {COPY.openThread}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
