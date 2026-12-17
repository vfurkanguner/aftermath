import { type BoardCard, CardBadge, waitingForTestSlotCopy, waitingForWholeSuiteCopy } from "@aftermath/contracts";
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
  // The harness's failure, not the card's: the owner (or the harness card) acts.
  "harness-error": "needs-you",
  // Cancelled or archived by the owner: in the Backlog's "Archived" group until restored.
  cancelled: "idle",
  // Merging main conflicts: the owner sends it back to In progress for its agent to resolve.
  "main-conflict": "needs-you",
  // AFT-565: the card's agent asked the owner a question: the owner answers in the card's chat.
  "needs-decision": "needs-you",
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
  "harness-error": "Harness error",
  cancelled: "Cancelled",
  "main-conflict": "Conflicts with main",
  "needs-decision": "Needs your decision",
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
      badge === "secret-found" ||
      badge === "harness-error")) ||
  (column === "test" && (badge === null || badge === "interrupted" || badge === "failed" || badge === "test-error"));

/** `HH:MM`, local time, 24 h; the raw value when it is not a date. */
export const clockTime = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/**
 * AFT-564: a Todo card whose dependencies are all met while the project's auto-pull is off (it
 * would start now with auto-pull on): the board offers its start (`card-start-ready`).
 */
export const readyWhileAutoPullOff = (column: string, waiting: BoardCard["todoWaiting"]): boolean =>
  column === "todo" && waiting?.kind === "auto-pull-off" && waiting.ready === true;
/** The hint before the button, and the button (exact copy). */
export const READY_AUTO_PULL_OFF = "Ready, auto-pull is off:";
export const START_READY = "Start";

/**
 * Why a Todo card waits, in words (C1 dispatcher), or null when the board shows nothing for it:
 * `attention` already has its own badge, and `auto-pull-off` would sit on every Todo card (a
 * ready one gets its hint in the card's actions instead, `readyWhileAutoPullOff`).
 */
export const todoWaitingText = (waiting: BoardCard["todoWaiting"]): string | null => {
  if (waiting === null) return null;
  switch (waiting.kind) {
    case "dependency": {
      const first = waiting.on[0];
      if (first === undefined) return null;
      if (waiting.on.length > 1) {
        // A Done one is waited on for its merge, not its run: say how many are like that.
        const done = waiting.on.filter((d) => d.done).length;
        const base = `Waiting on ${first.title} and ${waiting.on.length - 1} more`;
        return done === 0 ? base : `${base} (${done} done, not merged)`;
      }
      return first.done ? `Waiting on ${first.title} — not found in this card's branch` : `Waiting on ${first.title}`;
    }
    case "rate-limit":
      return `Rate limit until ${clockTime(waiting.resetsAt)}`;
    case "login":
      return "Account needs login";
    case "depth":
      return "Too deep: created by a nested agent";
    case "follow-up":
      return "Follow-up: collected weekly";
    case "attention":
    case "auto-pull-off":
      return null;
  }
};

/**
 * C1 §2: a failed run's retry waiting for its time (`BoardCard.retryAt`); C1 §3: a queued run
 * whose account is rate limited until then. Else null.
 */
export const retryText = (waitingFor: BoardCard["waitingFor"], retryAt: string | null): string | null =>
  retryAt === null
    ? null
    : waitingFor === "retry"
      ? `Retrying at ${clockTime(retryAt)}`
      : waitingFor === "rate-limit"
        ? `Rate limit until ${clockTime(retryAt)}`
        : null;

/**
 * A whole-suite run waiting past its claim (follow-ups G): for the whole-suite slot while another
 * run holds it; with the slot free (0 running) it waits only for a test slot (the max test runs
 * lowered below the runs in flight), so it says that, never "the whole-suite slot (0 running)".
 */
export const wholeSuiteWaitingText = (
  wholeSuiteRunning: number | null,
  testRunsRunning: number | null,
): { readonly kind: "whole-suite" | "test-run"; readonly text: string } =>
  wholeSuiteRunning === 0
    ? { kind: "test-run", text: waitingForTestSlotCopy(testRunsRunning) }
    : { kind: "whole-suite", text: waitingForWholeSuiteCopy(wholeSuiteRunning) };

export const RESUME = "Resume";
export const RUN_TESTS_AGAIN = "Run tests again";

const isBadge = Schema.is(CardBadge);
/** A plain string from the wire (`Thread.card.badge`) as a badge; anything else is none. */
export const toBadge = (value: string | null | undefined): Badge | null =>
  value != null && isBadge(value) ? value : null;
