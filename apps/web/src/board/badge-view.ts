import { type BoardCard, CardBadge } from "@aftermath/contracts";
import { Schema } from "effect";
import type { RunLampState } from "@/components/run-lamp";

/*
 * A card's run state in words and a lamp: the one mapping the board card (`CardBadges`) and the
 * sidebar's card-chat row both read, so the two can never tell different stories.
 */

export type Badge = NonNullable<BoardCard["badge"]>;

/** Each badge's lamp (the run-state signature). */
export const BADGE_LAMP: Readonly<Record<Badge, RunLampState>> = {
  starting: "queued",
  queued: "queued",
  running: "running",
  "needs-approval": "needs-you",
  interrupted: "needs-you",
  failed: "failed",
  "tests-failed": "failed",
  "test-error": "failed",
  reviewing: "running",
  "review-error": "failed",
  "rounds-exhausted": "needs-you",
  "rule-file": "needs-you",
  "secret-found": "failed",
};

const TESTING = "Testing…";
const REVIEWING_STARTING = "Reviewing…";
/** A starting "Set up e2e for this project" run (an agent turn, not a test). */
const SETTING_UP = "Setting up e2e…";
export const BADGE_TEXT: Readonly<Record<Exclude<Badge, "queued">, string>> = {
  starting: "Starting…",
  running: "Running",
  "needs-approval": "Needs approval",
  interrupted: "Interrupted",
  failed: "Failed",
  "tests-failed": "Tests failed",
  "test-error": "Test error",
  reviewing: "Reviewing",
  "review-error": "Review error",
  "rounds-exhausted": "Rounds used up",
  "rule-file": "Rule files changed",
  "secret-found": "Secret found",
};

export interface BadgeInput {
  readonly badge: Badge;
  readonly queuePosition: number | null;
  /** The live run's kind: a starting `setup` run is not a test, a starting `review` is a review. */
  readonly liveKind: BoardCard["liveKind"];
  /** The card is in Test (e2e): a start there is a test request (`Testing…`), not an agent's. */
  readonly testing: boolean;
}

/** The badge's words, with the board's variants (`Queued #2`, `Reviewing…`, `Testing…`). */
export const badgeText = ({ badge, queuePosition, liveKind, testing }: BadgeInput): string => {
  if (badge === "queued") return queuePosition === null ? "Queued" : `Queued #${queuePosition}`;
  if (badge === "starting") {
    if (liveKind === "setup") return SETTING_UP;
    if (liveKind === "review") return REVIEWING_STARTING;
    if (testing) return TESTING;
  }
  return BADGE_TEXT[badge];
};

/** The badges whose words are set in the danger tone. */
export const failedTone = (badge: Badge | null): boolean =>
  badge === "failed" ||
  badge === "tests-failed" ||
  badge === "test-error" ||
  badge === "review-error" ||
  badge === "secret-found";

/** The board offers Resume (In progress) or "Run tests again" (Test (e2e)) on the card. */
export const resumable = (column: string, badge: Badge | null): boolean =>
  (column === "in_progress" &&
    (badge === "interrupted" ||
      badge === "failed" ||
      badge === "tests-failed" ||
      badge === "test-error" ||
      badge === "secret-found")) ||
  (column === "test" && (badge === null || badge === "interrupted" || badge === "failed" || badge === "test-error"));

export const RESUME = "Resume";
export const RUN_TESTS_AGAIN = "Run tests again";

const isBadge = Schema.is(CardBadge);
/** A plain string from the wire (`Thread.card.badge`) as a badge; anything else is none. */
export const toBadge = (value: string | null | undefined): Badge | null =>
  value != null && isBadge(value) ? value : null;
