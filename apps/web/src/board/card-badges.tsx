import {
  type BoardCard,
  type CardMerge,
  NEEDS_YOU_KINDS,
  roundsText,
  sandboxSkipsCopy,
  TESTS_PASSED_COPY,
  WAITING_FOR_AGENT_SLOT_COPY,
  WAITING_FOR_APP_URL_COPY,
  waitingForTestSlotCopy,
  waitingForWholeSuiteCopy,
} from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
import { RunLamp } from "@/components/run-lamp";
import { resumeCard, useBoardGitBranch } from "@/data/board";
import { cn } from "@/lib/utils";
import { baseBehindText } from "./git-line";
import { BADGE_LAMP, badgeText, failedTone, RESUME, retryText, RUN_TESTS_AGAIN, todoWaitingText } from "./badge-view";
import { passedMeta } from "./card-tests";
import { MERGE_LAMP, mergeBadgeText, mergeTone } from "./merge-view";
import { Icon } from "@/components/ui/icon";

/**
 * Resume of an interrupted or failed card (`card-resume`); a sibling of the card's handle. In
 * Test (e2e) it is "Run tests again" (`card-run-tests`): the test is requested again.
 */
export function CardResume({ cardId, test = false }: { cardId: string; test?: boolean }) {
  const [busy, setBusy] = useState(false);
  const onClick = useCallback(() => {
    if (busy) return;
    setBusy(true);
    void resumeCard(cardId).finally(() => setBusy(false));
  }, [cardId, busy]);
  return (
    <button
      type="button"
      data-testid={test ? "card-run-tests" : "card-resume"}
      disabled={busy}
      onClick={onClick}
      className="h-6 min-w-6 rounded border border-border px-2 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50"
    >
      {test ? RUN_TESTS_AGAIN : RESUME}
    </button>
  );
}

const ACCOUNT_NEEDS_LOGIN = "Account needs login";
const WAITING_FOR_LOGIN = "Waiting for account login";

export const dependsOnLabel = (n: number): string => `Depends on ${n} card${n === 1 ? "" : "s"}`;
/** "Needs you": the rounds chip's tooltip. */
export const roundsLabel = (used: number, max: number): string => `Automatic rounds used: ${used} of ${max}`;
/** The badges that are a stored attention waiting for the owner: they carry the alert icon. */
const NEEDS_YOU_BADGES: ReadonlySet<string> = new Set(NEEDS_YOU_KINDS);

/** Quiet text beside a lamp: no box, no fill (unslop audit item 6). */
const STATE_CLASS = "inline-flex h-5 items-center gap-1.5 text-[11px] leading-none text-text-muted";
/** The mode tag: quiet mono text. */
const MODE_CLASS = "inline-flex h-5 items-center font-mono text-[11px] leading-none text-text-muted";

/** The card's run state (a lamp and muted text), its mode tag and its image count: text only, nothing interactive. */
export const CardBadges = memo(function CardBadges({
  badge,
  queuePosition,
  permissionMode,
  imageCount,
  failureReason,
  waitingFor,
  testRunsRunning = null,
  wholeSuiteRunning = null,
  retryAt = null,
  testsPassed = null,
  sandboxSkipped = 0,
  liveKind = null,
  testing = false,
  todoWaiting = null,
  dependencyCount = 0,
  rounds = 0,
  maxRounds = 0,
  attentionNote = null,
}: {
  badge: BoardCard["badge"];
  queuePosition: number | null;
  permissionMode: BoardCard["permissionMode"];
  imageCount: number;
  failureReason: BoardCard["failureReason"];
  waitingFor: BoardCard["waitingFor"];
  /** With `waitingFor: "test-run"`: the test runs holding a slot now. */
  testRunsRunning?: number | null;
  /** With `waitingFor: "whole-suite"`: the whole-suite runs running now. */
  wholeSuiteRunning?: number | null;
  /** With `waitingFor: "retry"`: when the retry starts (C1 §2). */
  retryAt?: BoardCard["retryAt"];
  /** A Done card's passing suite run: "Tests passed", the count and the duration. */
  testsPassed?: BoardCard["testsPassed"];
  /** A Done card's merge check skipped this many tests in the sandbox: always said, never a silent pass. */
  sandboxSkipped?: number;
  /** The live run's kind: a starting `setup` run is not a test. */
  liveKind?: BoardCard["liveKind"];
  /** The card is in Test (e2e): a start there is a test request (`Testing…`), not an agent's. */
  testing?: boolean;
  /** A Todo card's reason for not being started by the dispatcher (C1). */
  todoWaiting?: BoardCard["todoWaiting"];
  /** How many cards this one depends on (`dependsOn`): any at all shows the lock (spec). */
  dependencyCount?: number;
  /** "Needs you": automatic rounds used since the owner last acted (`2/3` against `maxRounds`). */
  rounds?: number;
  maxRounds?: number;
  /** The attention's message (`BoardCard.attentionNote`): the badge's tooltip. */
  attentionNote?: string | null;
}) {
  const waitingText = todoWaitingText(todoWaiting);
  const retrying = badge === "queued" ? retryText(waitingFor, retryAt) : null;
  // The waiting line carries the lock itself; otherwise a dependent card shows it on its own.
  const waitingOnDependency = waitingText !== null && todoWaiting?.kind === "dependency";
  const lockAlone = dependencyCount > 0 && !waitingOnDependency;
  if (
    badge === null &&
    permissionMode === "auto" &&
    imageCount === 0 &&
    testsPassed === null &&
    sandboxSkipped === 0 &&
    waitingText === null &&
    rounds === 0 &&
    !lockAlone
  )
    return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      {badge !== null ? (
        <span
          data-testid="card-badge"
          data-kind={badge}
          title={NEEDS_YOU_BADGES.has(badge) ? (attentionNote ?? undefined) : undefined}
          className={cn(STATE_CLASS, failedTone(badge) && "text-danger", NEEDS_YOU_BADGES.has(badge) && !failedTone(badge) && "text-warn")}
        >
          {NEEDS_YOU_BADGES.has(badge) ? (
            <Icon name="error" data-testid="card-attention-icon" className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <RunLamp state={BADGE_LAMP[badge]} aria-hidden="true" />
          )}
          {badgeText({ badge, queuePosition, liveKind, testing })}
        </span>
      ) : null}
      {badge === "queued" && waitingFor === "account-login" ? (
        <span data-testid="card-waiting-for" data-kind="account-login" className={cn(STATE_CLASS, "text-warn")}>
          {WAITING_FOR_LOGIN}
        </span>
      ) : null}
      {badge === "queued" && waitingFor === "test-run" ? (
        <span data-testid="card-waiting-for" data-kind="test-run" className={STATE_CLASS}>
          {waitingForTestSlotCopy(testRunsRunning)}
        </span>
      ) : null}
      {waitingFor === "whole-suite" ? (
        <span data-testid="card-waiting-for" data-kind="whole-suite" className={STATE_CLASS}>
          {waitingForWholeSuiteCopy(wholeSuiteRunning)}
        </span>
      ) : null}
      {badge === "queued" && (waitingFor === "app-url" || waitingFor === "agent-slot") ? (
        <span data-testid="card-waiting-for" data-kind={waitingFor} className={STATE_CLASS}>
          {waitingFor === "app-url" ? WAITING_FOR_APP_URL_COPY : WAITING_FOR_AGENT_SLOT_COPY}
        </span>
      ) : null}
      {retrying !== null ? (
        <span data-testid="card-waiting-for" data-kind={waitingFor ?? undefined} className={STATE_CLASS}>
          {retrying}
        </span>
      ) : null}
      {badge === "failed" && failureReason === "account-login-required" ? (
        <span data-testid="card-account-badge" className={cn(STATE_CLASS, "text-danger")}>
          {ACCOUNT_NEEDS_LOGIN}
        </span>
      ) : null}
      {lockAlone ? (
        <span
          data-testid="card-dependency-lock"
          role="img"
          aria-label={dependsOnLabel(dependencyCount)}
          title={dependsOnLabel(dependencyCount)}
          className={STATE_CLASS}
        >
          <Icon name="lock" className="size-3 shrink-0" aria-hidden="true" />
        </span>
      ) : null}
      {waitingText !== null && todoWaiting !== null ? (
        <span
          data-testid="card-todo-waiting"
          data-kind={todoWaiting.kind}
          className={cn(STATE_CLASS, "h-auto min-h-5 leading-snug", todoWaiting.kind !== "dependency" && "text-warn")}
        >
          {todoWaiting.kind === "dependency" ? (
            <Icon name="lock" data-testid="card-dependency-lock" className="size-3 shrink-0" aria-hidden="true" />
          ) : null}
          {waitingText}
        </span>
      ) : null}
      {rounds > 0 && maxRounds > 0 ? (
        <span
          data-testid="card-rounds"
          data-used={rounds}
          data-max={maxRounds}
          title={roundsLabel(rounds, maxRounds)}
          aria-label={roundsLabel(rounds, maxRounds)}
          className={cn(STATE_CLASS, "font-mono", rounds >= maxRounds && "text-warn")}
        >
          <Icon name="reload" className="size-3 shrink-0" aria-hidden="true" />
          {roundsText(rounds, maxRounds)}
        </span>
      ) : null}
      {testsPassed !== null ? (
        <span data-testid="card-tests-passed" className={STATE_CLASS}>
          {TESTS_PASSED_COPY}
          <span className="font-mono">{passedMeta(testsPassed.passed, testsPassed.durationMs)}</span>
        </span>
      ) : null}
      {sandboxSkipped > 0 ? (
        <span data-testid="card-sandbox-skips" data-count={sandboxSkipped} className={STATE_CLASS}>
          {sandboxSkipsCopy(sandboxSkipped)}
        </span>
      ) : null}
      {permissionMode !== "auto" ? (
        <span data-testid="card-mode-chip" className={MODE_CLASS}>
          {permissionMode}
        </span>
      ) : null}
      {imageCount > 0 ? (
        <span data-testid="card-image-count" data-count={imageCount} className={STATE_CLASS}>
          {`${imageCount} ${imageCount === 1 ? "image" : "images"}`}
        </span>
      ) : null}
    </div>
  );
});

/**
 * C2 §5: the card's worktree branched from a commit the project checkout has since moved past
 * ("Base is 12 commits behind main"). Text only: rebasing a card is not the harness's to do.
 */
export function CardStaleBase({ projectId, behind }: { projectId: string; behind: number }) {
  const branch = useBoardGitBranch(projectId);
  return (
    <div data-testid="card-stale-base" data-behind={behind} className={cn(STATE_CLASS, "mt-1 text-warn")}>
      {baseBehindText(behind, branch)}
    </div>
  );
}

/**
 * C3 §4: where the card stands in the merge queue (`card-merge-badge`): "Queued for merge (2nd)",
 * "Merging — typecheck", "Merged as 1a2b3c4", "Conflict — back to work", "Check failed: …",
 * "Waiting: …", "Reverted", "Revert needs a card". The full reason is the tooltip.
 */
export function CardMergeBadge({ merge, column }: { merge: CardMerge; column: BoardCard["column"] }) {
  const tone = mergeTone(merge);
  const text = mergeBadgeText(merge, column);
  return (
    <div
      data-testid="card-merge-badge"
      data-state={merge.state}
      title={merge.reason ?? text}
      className={cn(
        STATE_CLASS,
        "mt-1 h-auto min-h-5 min-w-0 leading-snug",
        tone === "danger" && "text-danger",
        tone === "warn" && "text-warn",
      )}
    >
      <RunLamp state={MERGE_LAMP[merge.state]} aria-hidden="true" />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  );
}
