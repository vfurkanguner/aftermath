import {
  type BoardCard,
  byAccountCopy,
  createdByCopy,
  OWNER_VIEWER_NAME,
  type Viewer,
  viewerKey,
  viewingCopy,
  NEEDS_YOU_KINDS,
  roundsText,
  sandboxSkipsCopy,
  TESTS_PASSED_COPY,
  WAITING_FOR_AGENT_SLOT_COPY,
  WAITING_FOR_APP_URL_COPY,
  WAITING_FOR_CARD_COLUMN_COPY,
  WAITING_FOR_SERVICE_COPY,
  WAITING_FOR_DISPATCH_HOLD_COPY,
  WAITING_FOR_DISPATCHER_COPY,
  WAITING_FOR_THREAD_COPY,
  waitingForMachineCopy,
  waitingForTestSlotCopy,
} from "@aftermath/contracts";
import { Fragment, memo, type ReactNode, useCallback, useState } from "react";
import { RunLamp, type RunLampState } from "@/components/run-lamp";
import { moveCard, resumeCard, useBoardCard, useBoardGitBranch } from "@/data/board";
import { useCardViewers } from "@/data/viewers";
import { Avatar } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { baseBehindText } from "./git-line";
import {
  BADGE_LAMP,
  badgeText,
  failedTone,
  READY_AUTO_PULL_OFF,
  RESUME,
  retryText,
  RUN_TESTS_AGAIN,
  START_READY,
  todoWaitingText,
  wholeSuiteWaitingText,
} from "./badge-view";
import { passedMeta } from "./card-tests";
import { MERGE_LAMP, mergeBadgeText, mergeTone } from "./merge-view";
import { Icon } from "@/components/ui/icon";
import { goalHue } from "./goal-view";
import { riskChipText } from "./card-drawer/risk-view";
import { FIELDS_COPY, typeTitle } from "./card-drawer/fields-view";

/**
 * AFT-564: "Ready, auto-pull is off: Start" on a Todo card whose dependencies are all met while
 * the project's auto-pull is off (`readyWhileAutoPullOff`): Start moves it into In progress, as a
 * drag there would.
 */
export function CardStartReady({ cardId }: { cardId: string }) {
  const [busy, setBusy] = useState(false);
  const onClick = useCallback(() => {
    if (busy) return;
    setBusy(true);
    void moveCard(cardId, "in_progress", 0).finally(() => setBusy(false));
  }, [cardId, busy]);
  return (
    <span data-testid="card-ready-hint" className="flex items-center gap-2 text-ui-xs text-text-muted">
      {READY_AUTO_PULL_OFF}
      <button
        type="button"
        data-testid="card-start-ready"
        disabled={busy}
        onClick={onClick}
        className="h-6 min-w-6 rounded-md px-2 text-ui-xs text-text shadow-outline outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
      >
        {START_READY}
      </button>
    </span>
  );
}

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
      className="h-6 min-w-6 rounded-md px-2 text-ui-xs text-text shadow-outline outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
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
 * the right, the meta icons (`CardMeta`). The drawer holds everything at length. A card with no
 * state and no meta has no status row (UI v2: the title, its chips, then the footer).
 */
export const CardStatusRow = memo(function CardStatusRow({ card, maxRounds }: { card: BoardCard; maxRounds: number }) {
  const branch = useBoardGitBranch(card.projectId);
  const viewers = useCardViewers(card.projectId, card.id, card.threadId);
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
  // AFT-632: the machine holds its suite (memory pressure, swapping, load): why, as a warning.
  if (badge === "queued" && waitingFor === "machine-load") waiting(waitingFor, waitingForMachineCopy(card.machineLoad), true);
  if (waitingFor === "whole-suite") {
    const w = wholeSuiteWaitingText(card.wholeSuiteRunning ?? null, card.testRunsRunning ?? null);
    waiting(w.kind, w.text);
  }
  if (badge === "queued" && (waitingFor === "app-url" || waitingFor === "agent-slot")) {
    waiting(waitingFor, waitingFor === "app-url" ? WAITING_FOR_APP_URL_COPY : WAITING_FOR_AGENT_SLOT_COPY);
  }
  // AFT-527: a queued agent run says what else holds it.
  if (badge === "queued" && waitingFor === "dispatch-hold") waiting(waitingFor, WAITING_FOR_DISPATCH_HOLD_COPY);
  if (badge === "queued" && waitingFor === "thread-busy") waiting(waitingFor, WAITING_FOR_THREAD_COPY);
  if (badge === "queued" && waitingFor === "card-moved") waiting(waitingFor, WAITING_FOR_CARD_COLUMN_COPY);
  if (badge === "queued" && waitingFor === "dispatcher") waiting(waitingFor, WAITING_FOR_DISPATCHER_COPY);
  // AFT-596: a Test run held because a service its tests need is down: which one, as a warning.
  if (badge === "queued" && waitingFor === "service") {
    waiting(waitingFor, card.serviceDown !== undefined && card.serviceDown !== "" ? card.serviceDown : WAITING_FOR_SERVICE_COPY, true);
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

  const lockShown = waitingText !== null && todoWaiting?.kind === "dependency";
  const meta = hasMeta(card, maxRounds, lockShown) || viewers.length > 0;
  if (segments.length === 0 && !meta) return null;
  return (
    <div data-testid="card-status-row" className="mt-3 flex h-5 min-w-0 items-center gap-1.5 text-ui-sm text-s3-muted">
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
      {meta ? <CardMeta card={card} maxRounds={maxRounds} lockShown={lockShown} viewers={viewers} /> : null}
    </div>
  );
});

/**
 * Goals 2: a child card's goal, a chip with the goal's title (truncated; the whole title is its
 * tooltip). UI 12 / UI v2 (`BoardCard.dc.html`): tinted in the goal's hue (its parent card's) with
 * the goal icon, so a goal's cards read as one family across the columns; a click on it opens the
 * goal (`BoardCard` routes the click: the chip sits inside the card's handle, so it is no control
 * of its own; from the keyboard, the card's drawer has the same link, `drawer-goal-link`).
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
      className={cn(CHIP_CLASS, "max-w-full min-w-0 cursor-pointer gap-1 hover:bg-s3-fill-2 hover:text-text")}
    >
      <Icon name="goal" size="auto" className="size-3 shrink-0 text-s3-muted" aria-hidden="true" />
      <span className="sr-only">Goal: </span>
      <span className="min-w-0 truncate">{goal.title}</span>
    </span>
  );
}

/** A chip on the card's chip row (22 px, `BoardCard.dc.html`); UI v3 (`.s3-lbl`): a soft neutral wash. */
const CHIP_CLASS = "inline-flex h-5.5 items-center rounded-sm bg-s3-fill px-2 text-ui-sm font-medium whitespace-nowrap text-s3-muted";

/**
 * UI v2: the row under the title: the card's goal (tinted in its hue) and its type ("feature",
 * outlined). Nothing to say: no row.
 */
export function CardChips({ card, hideGoal = false }: { card: BoardCard; hideGoal?: boolean }) {
  const goal = card.parentId !== undefined && !hideGoal;
  if (!goal && card.type === undefined) return null;
  return (
    <div data-testid="card-chips" className="mt-3 flex min-w-0 flex-wrap gap-1">
      {goal ? <CardGoalChip projectId={card.projectId} goalId={card.parentId!} /> : null}
      {card.type !== undefined ? (
        <span
          data-testid="card-type"
          data-type={card.type}
          title={typeTitle(card.type)}
          className={CHIP_CLASS}
        >
          <span className="sr-only">{`${FIELDS_COPY.type}: `}</span>
          {card.type}
        </span>
      ) : null}
    </div>
  );
}

/** Whether the status row has meta to show (`CardMeta`): with no status either, the row is left out. */
const hasMeta = (card: BoardCard, maxRounds: number, lockShown: boolean): boolean =>
  ((card.rounds ?? 0) > 0 && maxRounds > 0) ||
  (card.dependsOn.length > 0 && !lockShown) ||
  card.permissionMode !== "auto" ||
  card.imageCount > 0 ||
  card.createdBy !== null ||
  card.createdByAccount !== undefined;

/**
 * The meta icons at the end of the status row: quiet, icons and short numbers only. The goal and
 * the type are on the chip row; the source, priority and assignee in the footer (`CardFooter`).
 */
/** Cloud 4b: a viewer's name as shown (the host owner as "Owner" until a UI v2 card names them). */
const viewerName = (v: Viewer): string => (v.isOwner ? OWNER_VIEWER_NAME : (v.name ?? ""));

function CardMeta({
  card,
  maxRounds,
  lockShown,
  viewers,
}: {
  card: BoardCard;
  maxRounds: number;
  lockShown: boolean;
  viewers: readonly Viewer[];
}) {
  const dependencyCount = card.dependsOn.length;
  const rounds = card.rounds ?? 0;
  return (
    <div data-testid="card-meta" className="flex min-w-0 shrink-0 items-center gap-2">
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
      {card.createdByAccount !== undefined ? (
        <span
          data-testid="card-created-by-account"
          data-account={card.createdByAccount.accountId}
          title={byAccountCopy(card.createdByAccount.name)}
          className="inline-flex items-center gap-1"
        >
          <Avatar name={card.createdByAccount.name} seed={card.createdByAccount.accountId} size="xs" />
          <span className="sr-only">{byAccountCopy(card.createdByAccount.name)}</span>
        </span>
      ) : null}
      {viewers.length > 0 ? (
        <span
          data-testid="card-viewers"
          data-viewers={viewers.map(viewerKey).join(" ")}
          role="img"
          aria-label={viewingCopy(viewers.map(viewerName))}
          title={viewingCopy(viewers.map(viewerName))}
          className="inline-flex items-center"
        >
          {viewers.slice(0, 3).map((v, i) => (
            <Avatar key={viewerKey(v)} name={viewerName(v)} seed={v.accountId ?? viewerKey(v)} size="xs" className={i === 0 ? undefined : "-ml-1.5"} />
          ))}
        </span>
      ) : null}
      {card.createdBy !== null ? (
        <span data-testid="card-created-by" title={createdByCopy(card.createdBy)} className="inline-flex items-center">
          <Icon name="agent" size="auto" className="size-3" aria-hidden="true" />
          <span className="sr-only">{createdByCopy(card.createdBy)}</span>
        </span>
      ) : null}
    </div>
  );
}

/** The agent that works a card, by name ("Claude"; an unknown agent by its id). */
export { agentName as agentLabel } from "./card-footer-view";
