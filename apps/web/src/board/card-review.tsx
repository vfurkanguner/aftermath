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
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import type { StatusTone } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { getBoardSettings, openCardThread, setPipelineSettings } from "@/data/board";
import { useNow } from "@/lib/use-now";
import { openInEditorLater } from "@/side/editor/open-later";
import { cn } from "@/lib/utils";
import { DrawerSection } from "./card-drawer/drawer-section";
import { relativeTime } from "./card-drawer/history-sections";
import { bySeverity, type IndexedFinding, type PreviousRow, previousRows, previousTally, reviewRound, severityTally } from "./review-groups";

/*
 * The card drawer's Review tab (UI v2 `CardDrawer` tab="review"): the newest review run's verdict
 * in a box (its round, who reviewed it and when, the way into the reviewer's own chat, its
 * summary), its findings in one list, most severe first (a severity chip, the text, where), the
 * previous round's findings as this review checked them (fixed ones struck through), and the
 * Automatic rounds switch. Everything the reviewer wrote (summary, file, finding text, note) is
 * agent output: it is shown as plain text only (no markdown, no HTML, nothing that links or loads).
 */

const COPY = {
  approve: "Approved",
  changes: "Changes requested",
  error: "Review error",
  reviewing: "Reviewing…",
  openThread: "Open review thread",
  findings: "Findings",
  previous: "Previous round",
  finding: (n: number) => `Finding ${n}`,
  rounds: "Automatic rounds",
  roundsHint: (max: number) => `The agent fixes findings and asks for review again, up to ${max} round${max === 1 ? "" : "s"}`,
  /** The switch is "Run the pipeline automatically": the row says it reaches every project. */
  roundsScope: "Turns the automatic pipeline (reviews, tests, fixes) on or off for every project, not only this card.",
  roundsFailed: "Couldn't change automatic rounds.",
  round: (n: number, max: number) => `Round ${n} of ${max}`,
  reviewedBy: (who: string) => `reviewed by ${who}`,
  older: "older code",
  openDiff: (loc: string) => `Open the diff (${loc})`,
  openFile: (loc: string) => `Open ${loc} in the Editor`,
} as const;

/** "Needs you": a finding's state across rounds, beside where it is. */
export const ROUND_COPY: Record<FindingRound, string> = {
  new: "new",
  "not-fixed": "still not fixed",
};

/** Review convergence: how this re-review checked a previous finding it did not close. */
const STATUS_COPY: Record<PreviousFindingStatus, string> = {
  fixed: "fixed",
  "not-fixed": "not fixed (still open)",
  "no-longer-applies": "no longer applies",
};

/** Each severity's chip (UI v2): blocker and major in danger, minor warns, a nit is quiet. */
export const SEVERITY_VIEW: Readonly<Record<ReviewSeverity, { readonly label: string; readonly tone: StatusTone }>> = {
  blocker: { label: "Blocker", tone: "danger" },
  major: { label: "Major", tone: "danger" },
  minor: { label: "Minor", tone: "warning" },
  nit: { label: "Nit", tone: "neutral" },
};

/** A status tone's quiet fill and its text, for the severity chip and the verdict's tile. */
const TONE_FILL: Readonly<Record<StatusTone, string>> = {
  danger: "bg-status-danger-bg text-status-danger",
  warning: "bg-status-warning-bg text-status-warning",
  info: "bg-status-info-bg text-status-info",
  neutral: "bg-status-neutral-bg text-status-neutral",
  success: "bg-status-success-bg text-status-success",
  running: "bg-status-running-bg text-status-running",
  waiting: "bg-status-waiting-bg text-status-waiting",
};

/** One list box: rows on the surface, a hairline between them. */
const LIST = "flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface";
const ROW = "flex min-w-0 gap-2.5 px-3.5 py-3";

const location = (finding: ReviewFinding): string | null =>
  finding.file === undefined ? null : finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;

type Shown = "approve" | "changes" | "error" | "reviewing";
const SHOWN_VIEW: Readonly<Record<Shown, { readonly label: string; readonly tone: StatusTone; readonly icon: IconName }>> = {
  approve: { label: COPY.approve, tone: "success", icon: "approve" },
  changes: { label: COPY.changes, tone: "warning", icon: "warning" },
  error: { label: COPY.error, tone: "danger", icon: "error" },
  reviewing: { label: COPY.reviewing, tone: "running", icon: "review" },
};

function SeverityChip({ severity, quiet = false }: { severity: ReviewSeverity; quiet?: boolean }) {
  const view = SEVERITY_VIEW[severity];
  return (
    <span
      data-testid="drawer-review-severity"
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-md px-1.75 text-ui-xs font-semibold",
        TONE_FILL[quiet ? "neutral" : view.tone],
      )}
    >
      {view.label}
    </span>
  );
}

/** Where a finding is: opens the file at its line in the card's chat (its worktree) when it has one. */
function FindingLocation({ finding, threadId, projectId }: { finding: ReviewFinding; threadId: string | null; projectId: string }) {
  const loc = location(finding);
  if (loc === null) return null;
  const text = "min-w-0 font-mono text-ui-xs break-all text-text-muted";
  if (threadId === null) {
    return (
      <span data-testid="drawer-review-finding-loc" className={text}>
        {loc}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-testid="drawer-review-finding-loc"
      title={finding.file !== undefined ? COPY.openFile(loc) : COPY.openDiff(loc)}
      onClick={() => {
        openCardThread(threadId, projectId);
        // The card's chat opens the file in its Editor tab, at the line; a file the change deleted
        // is not there, so the chat shows the review diff instead.
        if (finding.file !== undefined) {
          openInEditorLater({ threadId, path: finding.file, line: finding.line ?? null, onMissing: () => openCardThread(threadId, projectId, { review: true }) });
        }
      }}
      className={cn(
        text,
        "-my-1 inline-flex min-h-6 w-fit max-w-full items-center rounded-sm text-left hover:text-text hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
      )}
    >
      {loc}
    </button>
  );
}

function FindingRow({
  item,
  showRound,
  threadId,
  projectId,
}: {
  item: IndexedFinding;
  showRound: boolean;
  threadId: string | null;
  projectId: string;
}) {
  const { finding, round } = item;
  return (
    <li data-testid="drawer-review-finding" data-severity={finding.severity} data-round={round} data-n={item.n} className={ROW}>
      <SeverityChip severity={finding.severity} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p data-testid="drawer-review-finding-text" className="text-ui-base leading-[19px] break-words whitespace-pre-wrap text-text">
          {finding.text}
        </p>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-xs text-text-muted">
          <FindingLocation finding={finding} threadId={threadId} projectId={projectId} />
          {showRound ? (
            <span data-testid="drawer-review-finding-round" className={round === "not-fixed" ? "font-medium text-status-warning" : undefined}>
              {ROUND_COPY[round]}
            </span>
          ) : null}
          {finding.origin === "older" ? <span>{COPY.older}</span> : null}
        </div>
      </div>
    </li>
  );
}

function PreviousCheck({ row }: { row: PreviousRow }) {
  const { check, finding } = row;
  const closed = check.status !== "not-fixed";
  const loc = finding !== null ? location(finding) : null;
  return (
    <li data-testid="drawer-review-previous-check" data-status={check.status} className={ROW}>
      {finding !== null ? <SeverityChip severity={finding.severity} quiet /> : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p
          data-testid="drawer-review-previous-text"
          className={cn("text-ui-base leading-[19px] break-words whitespace-pre-wrap", closed ? "text-text-muted line-through" : "text-text")}
        >
          <span className="sr-only">{`${STATUS_COPY[check.status]}: `}</span>
          {finding !== null ? finding.text : COPY.finding(check.finding)}
        </p>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-xs text-text-muted">
          {loc !== null ? <span className="min-w-0 font-mono break-all">{loc}</span> : null}
          {check.status !== "fixed" || finding === null ? (
            <span data-testid="drawer-review-previous-status" className={check.status === "not-fixed" ? "font-medium text-status-warning" : undefined}>
              {STATUS_COPY[check.status]}
            </span>
          ) : null}
          {check.note !== undefined ? <span className="min-w-0 break-words">{check.note}</span> : null}
        </div>
      </div>
    </li>
  );
}

/**
 * "Automatic rounds" (UI v2): the pipeline's switch, "Run the pipeline automatically" (one setting
 * across every project), read when the tab mounts; off while it is being read or saved.
 */
function AutoRoundsRow({ max }: { max: number }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void getBoardSettings().then((s) => {
      if (live && s !== null) setOn(s.autoPipeline);
    });
    return () => {
      live = false;
    };
  }, []);
  const change = (next: boolean) => {
    setBusy(true);
    setError(null);
    setOn(next);
    void setPipelineSettings({ autoPipeline: next }).then((r) => {
      setBusy(false);
      if (r.ok) setOn(r.settings.autoPipeline);
      else {
        setOn(!next);
        setError(COPY.roundsFailed);
      }
    });
  };
  return (
    <div data-testid="drawer-review-auto" className="flex items-center gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-0.75">
        <span id="drawer-review-auto-label" className="text-ui-base text-text">
          {COPY.rounds}
        </span>
        <span className="text-ui-sm text-text-muted">{COPY.roundsHint(max)}</span>
        <span id="drawer-review-auto-scope" data-testid="drawer-review-auto-scope" className="text-ui-sm text-text-muted">
          {COPY.roundsScope}
        </span>
        {error !== null ? (
          <span role="alert" className="text-ui-sm text-status-danger">
            {error}
          </span>
        ) : null}
      </div>
      <Switch
        data-testid="drawer-review-auto-switch"
        aria-labelledby="drawer-review-auto-label"
        aria-describedby="drawer-review-auto-scope"
        checked={on ?? false}
        disabled={on === null || busy}
        onCheckedChange={change}
      />
    </div>
  );
}

/**
 * Shown when the card has a review run. `card`: the live card (its badge says whether a review is
 * running or exhausted its rounds; its chat opens the files). `reviewer`: who reviewed it
 * ("Claude for Furkan": a review runs on the card's agent and account); null: not said.
 */
export function CardReview({
  card,
  review,
  projectId,
  rounds = null,
  reviewer = null,
}: {
  card: BoardCard;
  review: CardReviewData;
  projectId: string;
  /** Automatic rounds used and the limit; null: no round, no switch. */
  rounds?: { readonly used: number; readonly max: number } | null;
  reviewer?: string | null;
}) {
  const report = review.report;
  const active = review.state === "pending" || review.state === "queued" || review.state === "running";
  const shown: Shown = report !== null ? report.verdict : active ? "reviewing" : "error";
  const view = SHOWN_VIEW[shown];
  const exhausted = card.badge === "rounds-exhausted";
  const findings = report === null ? [] : bySeverity(report.findings, findingRounds(report));
  const previous = report?.previous ?? [];
  const prevRows = previousRows(previous, review.previousFindings);
  const now = useNow(review.endedAt !== null);
  const round = rounds !== null ? COPY.round(reviewRound(report?.verdict ?? null, rounds.used, rounds.max), rounds.max) : null;
  const rest = [
    reviewer !== null ? COPY.reviewedBy(reviewer) : null,
    review.endedAt !== null ? relativeTime(review.endedAt, now) : null,
  ].filter((s): s is string => s !== null);
  return (
    <section data-testid="drawer-review" data-verdict={report?.verdict ?? shown} aria-label="Review" className="flex flex-col gap-6">
      <div data-testid="drawer-review-verdict" className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5">
        <div className="flex items-center gap-3">
          <span className={cn("inline-flex size-9 shrink-0 items-center justify-center rounded-lg", TONE_FILL[view.tone])} aria-hidden="true">
            <Icon name={view.icon} size="md" weight="fill" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.75">
            <span data-testid="drawer-review-result" className="text-ui-md font-semibold text-text">
              {view.label}
            </span>
            {round !== null || rest.length > 0 ? (
              <span data-testid="drawer-review-sub" className="text-ui-sm text-text-muted">
                {round !== null ? (
                  <span data-testid="drawer-review-rounds" className="tabular-nums">
                    {round}
                  </span>
                ) : null}
                {(round !== null ? ["", ...rest] : rest).join(" · ")}
              </span>
            ) : null}
          </div>
          {review.threadId !== null ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-review-open-thread"
              className="shrink-0"
              onClick={() => {
                if (review.threadId !== null) openCardThread(review.threadId, projectId);
              }}
            >
              {COPY.openThread}
            </Button>
          ) : null}
        </div>
        {report !== null && report.summary.trim() !== "" ? (
          <p data-testid="drawer-review-summary" className="text-ui-base leading-relaxed break-words whitespace-pre-wrap text-text">
            {report.summary}
          </p>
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
        {report === null && !active ? (
          <p
            data-testid="drawer-review-error"
            className="flex items-start gap-2 rounded-lg border border-status-danger-border bg-status-danger-bg px-3 py-2 text-ui-base break-words text-text"
          >
            <Icon name="error" size="sm" className="mt-0.5 shrink-0 text-status-danger" aria-hidden="true" />
            <span className="min-w-0">{review.error ?? REVIEW_NO_VERDICT_COPY}</span>
          </p>
        ) : null}
      </div>

      {findings.length > 0 && report !== null ? (
        <DrawerSection
          title={COPY.findings}
          data-testid="drawer-review-findings"
          action={<span data-testid="drawer-review-tally" className="text-ui-sm text-text-muted">{severityTally(report.findings)}</span>}
        >
          <ul className={LIST}>
            {findings.map((item) => (
              <FindingRow key={item.n} item={item} showRound={previous.length > 0} threadId={card.threadId} projectId={projectId} />
            ))}
          </ul>
        </DrawerSection>
      ) : null}

      {prevRows.length > 0 ? (
        <DrawerSection
          title={COPY.previous}
          data-testid="drawer-review-previous"
          action={<span data-testid="drawer-review-previous-tally" className="text-ui-sm text-text-muted">{previousTally(previous)}</span>}
        >
          <ul className={LIST}>
            {prevRows.map((row) => (
              <PreviousCheck key={row.check.finding} row={row} />
            ))}
          </ul>
        </DrawerSection>
      ) : null}

      {rounds !== null ? <AutoRoundsRow max={rounds.max} /> : null}
    </section>
  );
}
