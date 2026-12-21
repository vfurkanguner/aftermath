import { type BoardCard, CARD_PRIORITY_LABELS, CARD_TYPE_LABELS, type CardPriority, type CardType } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";

/*
 * Card fields (2026-12-12): how a card's priority and type read on the board, in the drawer and in
 * the card's menu. Pure.
 */

export const PRIORITY_ICON: Readonly<Record<CardPriority, IconName>> = {
  urgent: "priorityUrgent",
  high: "priorityHigh",
  medium: "priorityMedium",
  low: "priorityLow",
  none: "priorityNone",
};

export const TYPE_ICON: Readonly<Record<CardType, IconName>> = { bug: "bug", feature: "feature", chore: "chore" };

export const FIELDS_COPY = {
  priority: "Priority",
  type: "Type",
  typeUnset: "Not set",
  typeUnsetHint: "Its agent sets it at the first run, from what the card asks.",
  bugTest: "Regression test",
  bugTestMissing: "None recorded yet: the review cannot approve this bug without one.",
  bugTestRecorded: "Fails before the fix, passes after",
  bugTestShow: "Show the test",
  failedBefore: "Before the fix",
  passedAfter: "After the fix",
  acceptance: "Acceptance tests",
  acceptanceNone: "None recorded yet: its agent writes them before the code change.",
  acceptanceApproved: "Approved",
  acceptanceWaiting: "Waiting for your OK",
  acceptanceRecorded: "Recorded",
  acceptanceApprove: "Approve tests",
  acceptanceGate: "Wait for my OK first",
} as const;

/** The acceptance tests' state line: approved, waiting for the owner, or just recorded. */
export const acceptanceState = (card: Pick<BoardCard, "acceptance" | "acceptanceGate">): string | null => {
  if (card.acceptance === undefined) return null;
  if (card.acceptance.approvedAt !== null) return FIELDS_COPY.acceptanceApproved;
  return card.acceptanceGate === true ? FIELDS_COPY.acceptanceWaiting : FIELDS_COPY.acceptanceRecorded;
};

/** The card icon's tooltip: "Priority: High", with aging ("Priority: Low (raised to Medium: waiting long)"). */
export const priorityTitle = (priority: CardPriority, aged: CardPriority | undefined): string =>
  `${FIELDS_COPY.priority}: ${CARD_PRIORITY_LABELS[priority]}${
    aged === undefined ? "" : ` (raised to ${CARD_PRIORITY_LABELS[aged]}: waiting long in To do)`
  }`;

export const typeTitle = (type: CardType): string => `${FIELDS_COPY.type}: ${CARD_TYPE_LABELS[type]}`;
