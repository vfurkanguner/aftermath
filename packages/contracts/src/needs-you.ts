import { AUTO_ROUNDS_DEFAULT, type BoardCard, type PreviousFindingStatus, type ReviewFinding } from "./board.js";

/*
 * "Needs you" (2026-12-07): which cards wait for the owner, why, and the one action that unblocks
 * each. Stuck is a state, not a stage: no column of its own. The board's strip, the card badges,
 * the notifier and `board_card_status` all read this one mapping, so they never disagree. Pure.
 *
 * A card needs the owner when its badge is a stored attention (the badge shows one only while
 * nothing of the card is live: a fix run that already started is not stuck), or when it sits in
 * Merge with a merge the queue refused. A `cancelled` card asks nothing of the owner: it is
 * archived (`isArchived`, the Backlog's "Archived" group), never a row here or a notification.
 */

export const NEEDS_YOU_KINDS = [
  "rounds-exhausted",
  "rule-file",
  "review-error",
  "harness-error",
  "secret-found",
  "tests-failed",
  "test-error",
  "failed",
  "interrupted",
  "merge",
  "main-conflict",
  "needs-decision",
] as const;
/**
 * Harness 2026-12-13: a Test card whose test run has waited in the queue `TEST_QUEUED_LONG_MS` or
 * more (no badge of its own: it is the `queued` badge, flagged by its wait).
 */
export const TEST_QUEUED_KIND = "test-queued";
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number] | typeof TEST_QUEUED_KIND;

/** Harness 2026-12-13: a queued test run this long (or longer) is in "Needs you". */
export const TEST_QUEUED_LONG_MS = 20 * 60_000;

/** Whether a test run requested at `requestedAt` (ISO) has waited `TEST_QUEUED_LONG_MS` by `nowMs`. */
export const testQueuedLong = (requestedAt: string, nowMs: number): boolean => {
  const at = Date.parse(requestedAt);
  return Number.isFinite(at) && nowMs - at >= TEST_QUEUED_LONG_MS;
};

/**
 * Harness 2026-12-15: the "main is red" card's e2e run (its Test run or `board_run_e2e`) goes first
 * in the test-slot queue; it is in "Needs you" only once it has waited this long for a slot.
 */
export const MAIN_RED_SLOT_WAIT_LONG_MS = 15 * 60_000;

/** The row's reason for it: `Main is red: its e2e run has waited 16 min for a test slot`. */
export const mainRedSlotReason = (waitingMs: number): string =>
  `Main is red: its e2e run has waited ${Math.max(1, Math.floor(waitingMs / 60_000))} min for a test slot`;

/** The row's reason: `Test run queued for 34 min`. */
export const testQueuedReason = (queuedMs: number): string =>
  `Test run queued for ${Math.max(1, Math.floor(queuedMs / 60_000))} min`;

/**
 * The one action a row offers. `resume`: `ResumeCard` (In progress: Resume; Review: Retry review /
 * let rule files through; Test (e2e): Run tests again). `merge`: `MergeCard`. `move-to-in-progress`: a move into In progress (its agent then merges main and
 * resolves the conflicts: `main-conflict`). `open-card`: open another card (`targetTitle`, the harness card). `open`: the
 * card's drawer.
 */
export type NeedsYouAction = "resume" | "merge" | "move-to-in-progress" | "open-card" | "open";

export interface NeedsYou {
  readonly kind: NeedsYouKind;
  /** What is wrong, in a few words ("Automatic rounds used up (3/3)"). */
  readonly reason: string;
  readonly action: NeedsYouAction;
  /** The action's button text. */
  readonly actionLabel: string;
  /** `open-card` only: the title of the card to open. */
  readonly targetTitle?: string;
}

export const NEEDS_YOU_TITLE = "Needs you";
export const needsYouHeading = (n: number): string => `${NEEDS_YOU_TITLE} (${n})`;

const REASON: Readonly<Record<Exclude<NeedsYouKind, "rounds-exhausted" | "merge" | "needs-decision" | typeof TEST_QUEUED_KIND>, string>> = {
  "rule-file": "Changes rule files: needs your go-ahead",
  "review-error": "The review ended without a verdict",
  "harness-error": "Harness error (not the card's code)",
  "secret-found": "Its change adds a secret",
  "tests-failed": "Tests failed",
  "test-error": "The tests could not run",
  failed: "The run failed",
  interrupted: "The run was interrupted",
  "main-conflict": "Merging main conflicts",
};

export const RESTART_WITH_FINDINGS = "Restart with the findings";
export const LET_THROUGH = "Let through & review";
export const OPEN_HARNESS_CARD = "Open the harness card";
export const MOVE_TO_IN_PROGRESS = "Move to In progress";
export const MERGE_AGAIN = "Merge again";
/** Risk policy: a strict change held in Merge for the owner. */
export const STRICT_APPROVAL_REASON = "Strict change: needs your approval to merge";
export const APPROVE_AND_MERGE = "Approve & merge";
export const OPEN_CARD = "Open";
/**
 * AFT-565: a card whose agent stopped for the owner's decision. The row's reason is the agent's
 * question (the attention's message), or this when it has none; its action opens the card, whose
 * chat takes the owner's answer (the reply starts a run with it).
 */
export const NEEDS_DECISION_REASON = "Waits for your decision";
export const ANSWER_LABEL = "Answer";

/** `2/3`: the rounds a card used of the automatic rounds per card. */
export const roundsText = (used: number, max: number): string => `${used}/${max}`;

/** The harness card a stopped card's message names: `see the Todo card “<title>”`. */
const HARNESS_CARD = /the Todo card “([^”]+)”/;
export const harnessCardTitleOf = (note: string | undefined): string | null => note?.match(HARNESS_CARD)?.[1] ?? null;

const ATTENTION_BADGES: ReadonlySet<string> = new Set(NEEDS_YOU_KINDS);

/** The column's own way of trying the step again, or null when it has none. */
const retryOf = (column: BoardCard["column"], badge: string): Pick<NeedsYou, "action" | "actionLabel"> | null => {
  switch (column) {
    case "in_progress":
      return badge === "interrupted" || badge === "failed" || badge === "harness-error" || badge === "test-error"
        ? { action: "resume", actionLabel: "Resume" }
        : badge === "secret-found"
          ? { action: "resume", actionLabel: "Resume to remove it" }
          : badge === "tests-failed" || badge === "rounds-exhausted"
            ? { action: "resume", actionLabel: RESTART_WITH_FINDINGS }
            : null;
    case "review":
      return badge === "rule-file"
        ? { action: "resume", actionLabel: LET_THROUGH }
        : badge === "review-error" || badge === "interrupted" || badge === "rounds-exhausted" || badge === "harness-error"
          ? { action: "resume", actionLabel: "Retry review" }
          : null;
    case "test":
      // A Test card with no live run can always run again (`engine.resume`); a harness stop that
      // names no harness card included (follow-ups A).
      return badge === "interrupted" || badge === "failed" || badge === "test-error" || badge === "harness-error"
        ? { action: "resume", actionLabel: "Run tests again" }
        : null;
    default:
      return null;
  }
};

const OPEN: Pick<NeedsYou, "action" | "actionLabel"> = { action: "open", actionLabel: OPEN_CARD };

/**
 * The card's "Needs you" row, or null when it does not wait for the owner. `maxRounds`: the
 * board's automatic rounds per card (`Board.autoRounds`).
 */
export const needsYouOf = (card: BoardCard, maxRounds: number = AUTO_ROUNDS_DEFAULT): NeedsYou | null => {
  const badge = card.badge;
  if (badge !== null && ATTENTION_BADGES.has(badge)) {
    const kind = badge as Exclude<NeedsYouKind, "merge" | typeof TEST_QUEUED_KIND>;
    if (kind === "needs-decision") {
      const question = card.attentionNote?.trim() ?? "";
      return { kind, reason: question === "" ? NEEDS_DECISION_REASON : question, action: "open", actionLabel: ANSWER_LABEL };
    }
    if (kind === "main-conflict") {
      return { kind, reason: REASON["main-conflict"], action: "move-to-in-progress", actionLabel: MOVE_TO_IN_PROGRESS };
    }
    const reason =
      kind === "rounds-exhausted"
        ? `Automatic rounds used up (${roundsText(card.rounds ?? maxRounds, maxRounds)})`
        : REASON[kind];
    if (kind === "harness-error") {
      const harness = card.harnessCard ?? harnessCardTitleOf(card.attentionNote);
      if (harness !== null) return { kind, reason, action: "open-card", actionLabel: OPEN_HARNESS_CARD, targetTitle: harness };
    }
    return { kind, reason, ...(retryOf(card.column, kind) ?? OPEN) };
  }
  const merge = card.merge;
  if (card.column === "merge" && badge === null && merge !== null && (merge.state === "failed" || merge.state === "conflict")) {
    const reason =
      merge.state === "conflict"
        ? "Merge conflict"
        : merge.reason === null
          ? "Not merged"
          : `Not merged: ${merge.reason}`;
    return { kind: "merge", reason, action: "merge", actionLabel: MERGE_AGAIN };
  }
  // Risk policy: a strict change the policy holds in Merge for the owner's approval.
  if (card.column === "merge" && badge === null && merge === null && card.risk?.level === "strict" && card.risk.ownerApproval) {
    return { kind: "merge", reason: STRICT_APPROVAL_REASON, action: "merge", actionLabel: APPROVE_AND_MERGE };
  }
  // Harness 2026-12-15: while main is red, the red card's e2e run waits first in line (flagged only
  // past `MAIN_RED_SLOT_WAIT_LONG_MS`); another card's Test run held for it is expected to wait.
  const red = card.mainRedSlot;
  if (red !== undefined) {
    if (red.standing === "held") return null;
    return red.waitingMs >= MAIN_RED_SLOT_WAIT_LONG_MS ? { kind: TEST_QUEUED_KIND, reason: mainRedSlotReason(red.waitingMs), ...OPEN } : null;
  }
  // Harness 2026-12-13: a test run waiting in the queue too long (the board says why it waits).
  const queuedMs = card.testQueuedMs;
  if (card.column === "test" && badge === "queued" && queuedMs !== undefined && queuedMs >= TEST_QUEUED_LONG_MS) {
    return { kind: TEST_QUEUED_KIND, reason: testQueuedReason(queuedMs), ...OPEN };
  }
  return null;
};

/**
 * Archived (2026-12-07): a Backlog card with the `cancelled` attention (the owner's Archive, or
 * `board_stop_card` with `cancel`). It sits in the Backlog's closed "Archived (N)" group, keeps its
 * history, and only "Restore to Backlog" takes it back. Never in "Needs you".
 */
export const isArchived = (card: Pick<BoardCard, "column" | "badge">): boolean =>
  card.column === "backlog" && card.badge === "cancelled";

/**
 * 2026-12-08: a Backlog follow-up card (`kind: "follow-up"`, not archived). It sits in the Backlog's
 * closed "Follow-ups (N)" group until the weekly batch collects it. Goals 4: a goal's follow-up
 * child is never in that group: it is one of its goal's cards.
 */
export const isFollowUpInBacklog = (card: Pick<BoardCard, "column" | "badge" | "kind"> & { readonly parentId?: string | undefined }): boolean =>
  card.column === "backlog" && card.kind === "follow-up" && card.badge !== "cancelled" && card.parentId === undefined;

/** The Backlog's follow-ups group heading: `Follow-ups (3)`. */
export const FOLLOW_UPS_GROUP_TITLE = "Follow-ups";
export const followUpsGroupHeading = (n: number): string => `${FOLLOW_UPS_GROUP_TITLE} (${n})`;

/** The Backlog's archive group heading: `Archived (3)`. */
export const ARCHIVED_TITLE = "Archived";
export const archivedHeading = (n: number): string => `${ARCHIVED_TITLE} (${n})`;
export const ARCHIVE_LABEL = "Archive";
export const RESTORE_LABEL = "Restore to Backlog";

/**
 * The card's needs-you state as a key (`kind@column`): a notification is sent at most once per
 * card per key, and again only after the card left that state. Null: it does not need the owner.
 */
export const needsYouKey = (card: BoardCard, maxRounds?: number): string | null => {
  const n = needsYouOf(card, maxRounds);
  return n === null ? null : `${n.kind}@${card.column}`;
};

/** Card fields: Urgent cards sit at the top of "Needs you"; the rest keep their order. */
export const urgentFirst = <T>(items: ReadonlyArray<T>, isUrgent: (item: T) => boolean): T[] => [
  ...items.filter(isUrgent),
  ...items.filter((i) => !isUrgent(i)),
];

/** The cards of a board that need the owner: Urgent ones first, then board order. */
export const needsYouCards = (
  cards: ReadonlyArray<BoardCard>,
  maxRounds?: number,
): ReadonlyArray<{ readonly card: BoardCard; readonly needs: NeedsYou }> =>
  urgentFirst(
    cards.flatMap((card) => {
      const needs = needsYouOf(card, maxRounds);
      return needs === null ? [] : [{ card, needs }];
    }),
    (row) => row.card.priority === "urgent",
  );

/** A review finding's state across rounds: new in the last review, or carried over as still not fixed. */
export type FindingRound = "new" | "not-fixed";

/**
 * Which findings of a report were carried over: an anchored re-review lists its new findings,
 * then every previous finding it checked `not-fixed` (`ReviewReport`).
 */
export const findingRounds = (report: {
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly previous?: ReadonlyArray<{ readonly status: PreviousFindingStatus }> | undefined;
}): ReadonlyArray<FindingRound> => {
  const carried = (report.previous ?? []).filter((p) => p.status === "not-fixed").length;
  const firstCarried = Math.max(0, report.findings.length - carried);
  return report.findings.map((_, i) => (i >= firstCarried ? "not-fixed" : "new"));
};
