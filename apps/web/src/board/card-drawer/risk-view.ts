import { RISK_LEVEL_LABELS, RISK_LEVELS, type RiskLevel } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/* Risk policy (2026-12-12): the card's risk level as the board and its drawer say it. Pure. */

export const RISK_COPY = {
  label: "Risk",
  notRead: "Read when its review starts",
  raise: "Raise the card's risk level",
  raiseButton: "Raise",
  raisedByYou: "Raised by you",
  policy: (level: RiskLevel | null) => (level === null ? "Policy's level" : `Policy's level (${RISK_LEVEL_LABELS[level]})`),
  raisedTo: (level: RiskLevel) => `Raise to ${RISK_LEVEL_LABELS[level]}`,
  path: {
    light: "Light: a review for blockers only, no follow-up card, no Test (e2e) step; the merge check still runs",
    normal: "Normal: the full review, Test (e2e) and merge check",
    strict: "Strict: the full path with the test-writing turn always on",
  } satisfies Record<RiskLevel, string>,
  ownerApproval: "Waits for your Merge once its tests pass",
} as const;

export const RISK_TONE: Readonly<Record<RiskLevel, StatusTone>> = { light: "success", normal: "neutral", strict: "warning" };

/** The levels the owner may raise to: those stricter than the policy's (all but light while unread). */
export const raiseOptions = (computed: RiskLevel | null): RiskLevel[] =>
  RISK_LEVELS.filter((l) => RISK_LEVELS.indexOf(l) > RISK_LEVELS.indexOf(computed ?? "light"));

/** A light or strict card's chip on the board. */
export const riskChipText = (level: RiskLevel): string =>
  level === "light" ? "Light change" : level === "strict" ? "Strict change" : "Normal change";
