import {
  type BoardCard,
  type CardReview as CardReviewData,
  type FindingRound,
  findingRounds,
  type PreviousFindingStatus,
  REVIEW_NO_VERDICT_COPY,
  type ReviewFinding,
  type ReviewSeverity,
  ROUNDS_EXHAUSTED_COPY,
} from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Icon, type IconName } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { openCardThread } from "@/data/board";
import { openInEditorLater } from "@/side/editor/open-later";
import { cn } from "@/lib/utils";
import { groupBySeverity, type IndexedFinding } from "./review-groups";

/*
 * The card drawer's Review tab (pipeline; UI 5 layout): the newest review run's verdict, its
 * summary, its findings grouped by severity (each a card: a severity mark, where, the text, and
 * whether it is new or still not fixed), how the previous round's findings were checked (folded),
 * the error of a review that ended without a verdict, and the way into the reviewer's own chat.
 * Everything the reviewer wrote (summary, file, finding text) is agent output: it is shown as
 * plain text only (no markdown, no HTML, nothing that links or loads).
 */

const COPY = {
  approve: "Approved",
  changes: "Changes requested",
  error: "Review error",
  reviewing: "Reviewing…",
  openThread: "Open review thread",
  previous: "Previous round",
  finding: "Finding",
  rounds: "Automatic rounds",
  older: "older code",
  openDiff: (loc: string) => `Open the diff (${loc})`,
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
const STATUS_VIEW: Record<PreviousFindingStatus, { readonly icon: IconName; readonly tone: string }> = {
  fixed: { icon: "check", tone: "text-status-success" },
  "not-fixed": { icon: "warning", tone: "text-status-warning" },
  "no-longer-applies": { icon: "minus", tone: "text-text-muted" },
};

/** Each severity's mark and colour, most severe first. */
export const SEVERITY_VIEW: Readonly<Record<ReviewSeverity, { readonly label: string; readonly icon: IconName; readonly tone: StatusTone }>> = {
  blocker: { label: "Blocker", icon: "danger", tone: "danger" },
  major: { label: "Major", icon: "warning", tone: "warning" },
  minor: { label: "Minor", icon: "info", tone: "info" },
  nit: { label: "Nit", icon: "dot", tone: "neutral" },
};
const SEVERITY_TEXT: Readonly<Record<StatusTone, string>> = {
  danger: "text-status-danger",
  warning: "text-status-warning",
  info: "text-status-info",
  neutral: "text-status-neutral",
  success: "text-status-success",
  running: "text-status-running",
  waiting: "text-status-waiting",
};

const location = (finding: ReviewFinding): string | null =>
  finding.file === undefined ? null : finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;

type Shown = "approve" | "changes" | "error" | "reviewing";
const SHOWN_VIEW: Readonly<Record<Shown, { readonly label: string; readonly tone: StatusTone; readonly icon: IconName }>> = {
  approve: { label: COPY.approve, tone: "success", icon: "approve" },
  changes: { label: COPY.changes, tone: "warning", icon: "edit" },
  error: { label: COPY.error, tone: "danger", icon: "error" },
  reviewing: { label: COPY.reviewing, tone: "running", icon: "review" },
};

type Indexed = IndexedFinding;

function FindingCard({ item, threadId, projectId }: { item: Indexed; threadId: string | null; projectId: string }) {
  const { finding, round } = item;
  const view = SEVERITY_VIEW[finding.severity];
  const loc = location(finding);
  return (
    <Card
      data-testid="drawer-review-finding"
      data-severity={finding.severity}
      data-round={round}
      className="flex-row gap-3 px-3 py-3"
    >
      <Icon
        name={view.icon}
        size="md"
        weight={finding.severity === "nit" ? "regular" : "fill"}
        className={cn("mt-0.5 shrink-0", SEVERITY_TEXT[view.tone])}
        label={view.label}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge tone={view.tone}>{view.label}</StatusBadge>
          <StatusBadge data-testid="drawer-review-finding-round" tone={round === "not-fixed" ? "warning" : "info"}>
            {ROUND_COPY[round]}
          </StatusBadge>
          {finding.origin === "older" ? <StatusBadge tone="neutral">{COPY.older}</StatusBadge> : null}
          <span className="ml-auto text-ui-sm text-text-muted tabular-nums">{`#${item.n}`}</span>
        </div>
        {loc !== null ? (
          threadId !== null ? (
            <button
              type="button"
              data-testid="drawer-review-finding-loc"
              title={finding.file !== undefined ? `Open ${loc} in the Editor` : COPY.openDiff(loc)}
              onClick={() => {
                openCardThread(threadId, projectId);
                // The card's chat (its worktree) opens the file in its Editor tab, at the line; a
                // file the change deleted is not there, so the chat shows the review diff instead.
                if (finding.file !== undefined) {
                  openInEditorLater({ threadId, path: finding.file, line: finding.line ?? null, onMissing: () => openCardThread(threadId, projectId, { review: true }) });
                }
              }}
              className="min-h-6 w-fit max-w-full rounded-md border border-border bg-surface-2 px-2 py-0.5 text-left font-mono text-ui-sm break-all text-text hover:bg-control-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              {loc}
            </button>
          ) : (
            <span
              data-testid="drawer-review-finding-loc"
              className="w-fit max-w-full rounded-md border border-border bg-surface-2 px-2 py-0.5 font-mono text-ui-sm break-all text-text"
            >
              {loc}
            </span>
          )
        ) : null}
        <p
          data-testid="drawer-review-finding-text"
          className="max-w-[72ch] text-ui-base leading-relaxed break-words whitespace-pre-wrap text-text"
        >
          {finding.text}
        </p>
      </div>
    </Card>
  );
}

/**
 * Shown when the card has a review run. `card`: the live card (its badge says whether a review is
 * running or exhausted its rounds; its chat opens the diff).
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
  const [previousOpen, setPreviousOpen] = useState(false);
  const report = review.report;
  const active = review.state === "pending" || review.state === "queued" || review.state === "running";
  const shown: Shown = report !== null ? report.verdict : active ? "reviewing" : "error";
  const view = SHOWN_VIEW[shown];
  const exhausted = card.badge === "rounds-exhausted";
  const groups = report === null ? [] : groupBySeverity(report.findings, findingRounds(report));
  const previous = report?.previous ?? [];
  return (
    <section data-testid="drawer-review" data-verdict={report?.verdict ?? shown} aria-label="Review" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <StatusBadge tone={view.tone} className="h-6 px-2.5 text-ui-sm [&_svg]:size-icon-sm">
          <Icon name={view.icon} size="sm" aria-hidden="true" />
          <span data-testid="drawer-review-result">{view.label}</span>
        </StatusBadge>
        {review.threadId !== null ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-review-open-thread"
            className="ml-auto"
            onClick={() => {
              if (review.threadId !== null) openCardThread(review.threadId, projectId);
            }}
          >
            <Icon name="chat" size="sm" aria-hidden="true" />
            {COPY.openThread}
          </Button>
        ) : null}
      </div>
      {rounds !== null && rounds.used > 0 ? (
        <div className="flex items-center gap-3">
          <span data-testid="drawer-review-rounds" className="shrink-0 text-ui-base text-text tabular-nums">
            {`${COPY.rounds} ${rounds.used}/${rounds.max}`}
          </span>
          <Meter
            value={Math.min(rounds.used, rounds.max)}
            max={Math.max(rounds.max, 1)}
            tone={rounds.used >= rounds.max ? "warning" : "info"}
            aria-label={COPY.rounds}
            valueText={`${rounds.used} of ${rounds.max}`}
            className="max-w-40"
          />
        </div>
      ) : null}
      {exhausted ? (
        <p
          data-testid="drawer-review-exhausted"
          className="flex items-start gap-2 rounded-lg border border-status-warning-border bg-status-warning-bg px-3 py-2 text-ui-base text-text"
        >
          <Icon name="warning" size="sm" className="mt-0.5 shrink-0 text-status-warning" aria-hidden="true" />
          <span>{ROUNDS_EXHAUSTED_COPY}</span>
        </p>
      ) : null}
      {report !== null ? (
        <p
          data-testid="drawer-review-summary"
          className="max-w-[72ch] text-ui-base leading-relaxed break-words whitespace-pre-wrap text-text"
        >
          {report.summary}
        </p>
      ) : null}
      {report === null && !active ? (
        <p
          data-testid="drawer-review-error"
          className="flex items-start gap-2 rounded-lg border border-status-danger-border bg-status-danger-bg px-3 py-2 text-ui-base break-words text-text"
        >
          <Icon name="error" size="sm" className="mt-0.5 shrink-0 text-status-danger" aria-hidden="true" />
          <span className="min-w-0">{review.error ?? REVIEW_NO_VERDICT_COPY}</span>
        </p>
      ) : null}
      {groups.length > 0 ? (
        <div data-testid="drawer-review-findings" className="flex flex-col gap-4">
          {groups.map((group) => {
            const sv = SEVERITY_VIEW[group.severity];
            return (
              <section key={group.severity} aria-label={sv.label} data-testid="drawer-review-group" data-severity={group.severity} className="flex flex-col gap-2">
                <h4 className={cn("inline-flex items-center gap-1.5 text-ui-sm font-semibold", SEVERITY_TEXT[sv.tone])}>
                  <Icon name={sv.icon} size="sm" aria-hidden="true" />
                  {`${sv.label} · ${group.items.length}`}
                </h4>
                <ol className="flex flex-col gap-2">
                  {group.items.map((item) => (
                    <li key={item.n}>
                      <FindingCard item={item} threadId={card.threadId} projectId={projectId} />
                    </li>
                  ))}
                </ol>
              </section>
            );
          })}
        </div>
      ) : null}
      {previous.length > 0 ? (
        <div className="flex flex-col gap-2">
          <button
            type="button"
            data-testid="drawer-review-previous-toggle"
            aria-expanded={previousOpen}
            onClick={() => setPreviousOpen((v) => !v)}
            className="inline-flex w-fit items-center gap-1.5 rounded-md px-1 py-1 text-ui-base font-medium text-text hover:bg-control-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <Icon name={previousOpen ? "chevronDown" : "chevronRight"} size="sm" className="text-text-muted" aria-hidden="true" />
            {`${COPY.previous} · ${previous.length}`}
          </button>
          <ul data-testid="drawer-review-previous" hidden={!previousOpen} className="flex flex-col gap-1.5 pl-1">
            {previous.map((check) => {
              const sv = STATUS_VIEW[check.status];
              return (
                <li
                  key={check.finding}
                  data-testid="drawer-review-previous-check"
                  data-status={check.status}
                  className="flex items-start gap-2 text-ui-base break-words text-text"
                >
                  <Icon name={sv.icon} size="sm" className={cn("mt-0.5 shrink-0", sv.tone)} aria-hidden="true" />
                  <span className="min-w-0 max-w-[72ch]">
                    {COPY.finding} {check.finding}: {STATUS_COPY[check.status]}
                    {check.note !== undefined ? <span className="text-text-muted"> — {check.note}</span> : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
