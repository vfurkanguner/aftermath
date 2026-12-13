import {
  type BoardCard,
  createdByCopy,
  NEEDS_YOU_KINDS,
  priorityOf,
  roundsText,
  sandboxSkipsCopy,
  TESTS_PASSED_COPY,
  WAITING_FOR_AGENT_SLOT_COPY,
  WAITING_FOR_APP_URL_COPY,
  waitingForTestSlotCopy,
} from "@aftermath/contracts";
import { Fragment, memo, type ReactNode, useCallback, useState } from "react";
import { RunLamp, type RunLampState } from "@/components/run-lamp";
import { resumeCard, useBoardCard, useBoardGitBranch } from "@/data/board";
import { cn } from "@/lib/utils";
import { baseBehindText } from "./git-line";
import { BADGE_LAMP, badgeText, failedTone, RESUME, retryText, RUN_TESTS_AGAIN, todoWaitingText, wholeSuiteWaitingText } from "./badge-view";
import { passedMeta } from "./card-tests";
import { MERGE_LAMP, mergeBadgeText, mergeTone } from "./merge-view";
import { Icon } from "@/components/ui/icon";
import { HUE_TEXT, HUE_TINT } from "@/components/ui/hue";
import { goalHue } from "./goal-view";
import { riskChipText } from "./card-drawer/risk-view";
import { PRIORITY_ICON, priorityTitle, showsPriority, TYPE_ICON, typeTitle } from "./card-drawer/fields-view";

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
      className="h-6 min-w-6 rounded-md border border-border px-2 text-ui-xs text-text outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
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

/** A segment of the status line: inline, so the line truncates as one run of text. */
const SEGMENT_CLASS = "inline";
/** A lamp or icon inside the status line, centred on the text. */
const MARK_CLASS = "mr-1.5 inline-block align-middle";

/** The live run's subtle ring around its lamp (UI 7): drawn while an agent, a review or a test works. */
const LIVE_BADGES: ReadonlySet<string> = new Set(["running", "reviewing", "starting"]);

function Lamp({ state, live }: { state: RunLampState; live: boolean }) {
  if (!live) return <RunLamp state={state} aria-hidden="true" className={MARK_CLASS} />;
  return (
    <span className={cn(MARK_CLASS, "relative inline-flex size-3 items-center justify-center")}>
      <span data-testid="card-progress-ring" aria-hidden="true" className="board-progress-ring absolute inset-0 rounded-full" />
      <RunLamp state={state} aria-hidden="true" />
    </span>
  );
}

/** A " · " between two segments of the status line. */
const Sep = () => (
  <span aria-hidden="true" className="px-1 text-text-muted">
    ·
  </span>
);

type Segment = { readonly key: string; readonly node: ReactNode; readonly text: string };

/**
 * UI 7: the card's one status line under its title: the run state (lamp and short words), then
 * what it waits for, its merge, its tests or its stale base, each a few words and joined by " · ".
 * It never wraps: what does not fit is cut with an ellipsis, and the whole line is its tooltip. On
 * the right, the meta icons (`CardMeta`). The drawer holds everything at length.
 */
export const CardStatusRow = memo(function CardStatusRow({
  card,
  maxRounds,
  hideGoal = false,
}: {
  card: BoardCard;
  maxRounds: number;
  /** Goals 2: the swimlanes already say the goal, so the card's own chip is left out there. */
  hideGoal?: boolean;
}) {
  const branch = useBoardGitBranch(card.projectId);
  const {
    badge,
    queuePosition,
    failureReason,
    waitingFor,
    retryAt,
    testsPassed,
    liveKind,
    merge,
    baseBehind,
    attentionNote,
  } = card;
  const testing = card.column === "test";
  const todoWaiting = card.column === "todo" ? card.todoWaiting : null;
  const sandboxSkipped = card.sandboxSkipped ?? 0;
  const waitingText = todoWaitingText(todoWaiting);
  const retrying = badge === "queued" ? retryText(waitingFor, retryAt) : null;
  const segments: Segment[] = [];

  if (badge !== null) {
    const words = badgeText({ badge, queuePosition, liveKind, testing });
    const needsYou = NEEDS_YOU_BADGES.has(badge);
    segments.push({
      key: "badge",
      text: words,
      node: (
        <span
          data-testid="card-badge"
          data-kind={badge}
          title={needsYou ? (attentionNote ?? undefined) : undefined}
          className={cn(SEGMENT_CLASS, failedTone(badge) ? "text-status-danger" : needsYou ? "text-status-warning" : "text-text")}
        >
          {needsYou ? (
            <Icon name="error" size="auto" data-testid="card-attention-icon" className={cn(MARK_CLASS, "size-3")} aria-hidden="true" />
          ) : (
            <Lamp state={BADGE_LAMP[badge]} live={LIVE_BADGES.has(badge)} />
          )}
          {words}
        </span>
      ),
    });
  }
  const waiting = (kind: string, text: string, warn = false): void => {
    segments.push({
      key: `waiting-${kind}`,
      text,
      node: (
        <span data-testid="card-waiting-for" data-kind={kind} className={cn(SEGMENT_CLASS, warn && "text-status-warning")}>
          {text}
        </span>
      ),
    });
  };
  if (badge === "queued" && waitingFor === "account-login") waiting("account-login", WAITING_FOR_LOGIN, true);
  if (badge === "queued" && waitingFor === "test-run") waiting("test-run", waitingForTestSlotCopy(card.testRunsRunning ?? null));
  if (waitingFor === "whole-suite") {
    const w = wholeSuiteWaitingText(card.wholeSuiteRunning ?? null, card.testRunsRunning ?? null);
    waiting(w.kind, w.text);
  }
  if (badge === "queued" && (waitingFor === "app-url" || waitingFor === "agent-slot")) {
    waiting(waitingFor, waitingFor === "app-url" ? WAITING_FOR_APP_URL_COPY : WAITING_FOR_AGENT_SLOT_COPY);
  }
  if (retrying !== null) waiting(waitingFor ?? "retry", retrying);
  if (badge === "failed" && failureReason === "account-login-required") {
    segments.push({
      key: "account",
      text: ACCOUNT_NEEDS_LOGIN,
      node: (
        <span data-testid="card-account-badge" className={cn(SEGMENT_CLASS, "text-status-danger")}>
          {ACCOUNT_NEEDS_LOGIN}
        </span>
      ),
    });
  }
  if (waitingText !== null && todoWaiting !== null) {
    const dependency = todoWaiting.kind === "dependency";
    segments.push({
      key: "todo-waiting",
      text: waitingText,
      node: (
        <span
          data-testid="card-todo-waiting"
          data-kind={todoWaiting.kind}
          className={cn(SEGMENT_CLASS, !dependency && "text-status-warning")}
        >
          {dependency ? (
            <Icon name="lock" size="auto" data-testid="card-dependency-lock" className={cn(MARK_CLASS, "size-3")} aria-hidden="true" />
          ) : null}
          {waitingText}
        </span>
      ),
    });
  }
  if (merge !== null) {
    const tone = mergeTone(merge);
    const text = mergeBadgeText(merge, card.column);
    segments.push({
      key: "merge",
      text,
      node: (
        <span
          data-testid="card-merge-badge"
          data-state={merge.state}
          title={merge.reason ?? text}
          className={cn(SEGMENT_CLASS, tone === "danger" && "text-status-danger", tone === "warn" && "text-status-warning")}
        >
          <Lamp state={MERGE_LAMP[merge.state]} live={merge.state === "merging"} />
          {text}
        </span>
      ),
    });
  }
  if (testsPassed !== null) {
    const meta = passedMeta(testsPassed.passed, testsPassed.durationMs);
    segments.push({
      key: "tests",
      text: `${TESTS_PASSED_COPY} ${meta}`,
      node: (
        <span data-testid="card-tests-passed" className={SEGMENT_CLASS}>
          {segments.length === 0 ? <Lamp state="running" live={false} /> : null}
          {TESTS_PASSED_COPY} <span className="font-mono">{meta}</span>
        </span>
      ),
    });
  }
  if (sandboxSkipped > 0) {
    const text = sandboxSkipsCopy(sandboxSkipped);
    segments.push({
      key: "skips",
      text,
      node: (
        <span data-testid="card-sandbox-skips" data-count={sandboxSkipped} className={SEGMENT_CLASS}>
          {text}
        </span>
      ),
    });
  }
  // Risk policy: a light or strict card says so (normal is the default path: nothing to say).
  const risk = card.risk;
  if (risk !== undefined && risk.level !== "normal" && card.column !== "done") {
    const text = riskChipText(risk.level);
    segments.push({
      key: "risk",
      text,
      node: (
        <span
          data-testid="card-risk"
          data-level={risk.level}
          title={risk.reasons.join("\n")}
          className={cn(SEGMENT_CLASS, risk.level === "strict" ? "text-status-warning" : undefined)}
        >
          {text}
        </span>
      ),
    });
  }
  if (baseBehind !== null) {
    const text = baseBehindText(baseBehind, branch);
    segments.push({
      key: "stale",
      text,
      node: (
        <span data-testid="card-stale-base" data-behind={baseBehind} className={cn(SEGMENT_CLASS, "text-status-warning")}>
          {text}
        </span>
      ),
    });
  }

  return (
    <div data-testid="card-status-row" className="mt-1.5 flex h-5 min-w-0 items-center gap-2 text-ui-xs text-text-muted">
      {segments.length > 0 ? (
        <div data-testid="card-status" title={segments.map((s) => s.text).join(" · ")} className="min-w-0 flex-1 truncate">
          {segments.map((s, n) => (
            <Fragment key={s.key}>
              {n > 0 ? <Sep /> : null}
              {s.node}
            </Fragment>
          ))}
        </div>
      ) : (
        <div className="flex-1" />
      )}
      <CardMeta card={card} maxRounds={maxRounds} lockShown={waitingText !== null && todoWaiting?.kind === "dependency"} hideGoal={hideGoal} />
    </div>
  );
});

/**
 * Goals 2: a child card's goal on its meta line, a small chip with the goal's title (truncated; the
 * whole title is its tooltip). UI 12: tinted in the goal's hue (its parent card's), so a goal's
 * cards read as one family across the columns; a click on it opens the goal (`BoardCard` routes the
 * click: the chip sits inside the card's handle, so it is no control of its own; from the keyboard,
 * the card's drawer has the same link, `drawer-goal-link`).
 */
export function CardGoalChip({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  if (goal === undefined) return null;
  const hue = goalHue(goalId);
  return (
    <span
      data-testid="card-goal-chip"
      data-goal-id={goalId}
      data-hue={hue}
      title={`Goal: ${goal.title}`}
      className={cn("inline-flex h-4 max-w-28 min-w-0 cursor-pointer items-center gap-1 rounded-full px-1.5 hover:underline", HUE_TINT[hue], HUE_TEXT[hue])}
    >
      <Icon name="goal" size="auto" className="size-2.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">Goal: </span>
      <span className="min-w-0 truncate">{goal.title}</span>
    </span>
  );
}

/** The meta icons at the end of the status row: quiet, icons and short numbers only. */
function CardMeta({
  card,
  maxRounds,
  lockShown,
  hideGoal,
}: {
  card: BoardCard;
  maxRounds: number;
  lockShown: boolean;
  hideGoal: boolean;
}) {
  const dependencyCount = card.dependsOn.length;
  const priority = priorityOf(card);
  const rounds = card.rounds ?? 0;
  const agentTitle = [agentLabel(card.agent), card.model, card.branch].filter((x) => x !== null && x !== "").join(" · ");
  return (
    <div data-testid="card-meta" className="flex min-w-0 shrink-0 items-center gap-2">
      {showsPriority(priority, card.agedPriority) ? (
        <span
          data-testid="card-priority"
          data-priority={priority}
          data-aged={card.agedPriority}
          role="img"
          aria-label={priorityTitle(priority, card.agedPriority)}
          title={priorityTitle(priority, card.agedPriority)}
          className={cn("inline-flex items-center", priority === "urgent" && "text-status-danger", priority === "high" && "text-text")}
        >
          <Icon name={PRIORITY_ICON[card.agedPriority ?? priority]} size="auto" className="size-3.5" aria-hidden="true" />
        </span>
      ) : null}
      {card.type !== undefined ? (
        <span
          data-testid="card-type"
          data-type={card.type}
          role="img"
          aria-label={typeTitle(card.type)}
          title={typeTitle(card.type)}
          className={cn("inline-flex items-center", card.type === "bug" && "text-status-danger")}
        >
          <Icon name={TYPE_ICON[card.type]} size="auto" className="size-3.5" aria-hidden="true" />
        </span>
      ) : null}
      {card.parentId !== undefined && !hideGoal ? <CardGoalChip projectId={card.projectId} goalId={card.parentId} /> : null}
      {rounds > 0 && maxRounds > 0 ? (
        <span
          data-testid="card-rounds"
          data-used={rounds}
          data-max={maxRounds}
          title={roundsLabel(rounds, maxRounds)}
          aria-label={roundsLabel(rounds, maxRounds)}
          role="img"
          className={cn(
            "inline-flex h-4 items-center gap-0.5 rounded-full bg-surface-2 px-1.5 font-mono",
            rounds >= maxRounds && "bg-status-warning-bg text-status-warning",
          )}
        >
          <Icon name="reload" size="auto" className="size-2.5" aria-hidden="true" />
          {roundsText(rounds, maxRounds)}
        </span>
      ) : null}
      {dependencyCount > 0 && !lockShown ? (
        <span
          data-testid="card-dependency-lock"
          role="img"
          aria-label={dependsOnLabel(dependencyCount)}
          title={dependsOnLabel(dependencyCount)}
          className="inline-flex items-center gap-0.5 tabular-nums"
        >
          <Icon name="lock" size="auto" className="size-3" aria-hidden="true" />
          {dependencyCount}
        </span>
      ) : null}
      {card.permissionMode !== "auto" ? (
        <span data-testid="card-mode-chip" title={`Mode: ${card.permissionMode}`} className="font-mono">
          {card.permissionMode}
        </span>
      ) : null}
      {card.imageCount > 0 ? (
        <span
          data-testid="card-image-count"
          data-count={card.imageCount}
          role="img"
          aria-label={`${card.imageCount} ${card.imageCount === 1 ? "image" : "images"}`}
          title={`${card.imageCount} ${card.imageCount === 1 ? "image" : "images"}`}
          className="inline-flex items-center gap-0.5 tabular-nums"
        >
          <Icon name="image" size="auto" className="size-3" aria-hidden="true" />
          {card.imageCount}
        </span>
      ) : null}
      {card.createdBy !== null ? (
        <span data-testid="card-created-by" title={createdByCopy(card.createdBy)} className="inline-flex items-center">
          <Icon name="agent" size="auto" className="size-3" aria-hidden="true" />
          <span className="sr-only">{createdByCopy(card.createdBy)}</span>
        </span>
      ) : null}
      <span data-testid="card-agent" title={agentTitle} className="inline-flex items-center">
        <Icon name="claude" size="auto" className="size-3 text-brand-claude" aria-hidden="true" />
        <span className="sr-only">{agentTitle}</span>
      </span>
    </div>
  );
}

const AGENT_LABEL: Readonly<Record<string, string>> = { claude: "Claude" };
/** The agent that works a card, by name ("Claude"; an unknown agent by its id). */
export const agentLabel = (agent: string): string => AGENT_LABEL[agent] ?? agent;
