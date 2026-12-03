import { type BoardCard, TESTS_PASSED_COPY, WAITING_FOR_TEST_RUN_COPY } from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
import { RunLamp, type RunLampState } from "@/components/run-lamp";
import { resumeCard } from "@/data/board";
import { cn } from "@/lib/utils";
import { passedMeta } from "./card-tests";


const RUN_TESTS_AGAIN = "Run tests again";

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
      {test ? RUN_TESTS_AGAIN : "Resume"}
    </button>
  );
}

const ACCOUNT_NEEDS_LOGIN = "Account needs login";
const WAITING_FOR_LOGIN = "Waiting for account login";

/** Quiet text beside a lamp: no box, no fill (unslop audit item 6). */
const STATE_CLASS = "inline-flex h-5 items-center gap-1.5 text-[11px] leading-none text-text-muted";
/** The mode tag: quiet mono text. */
const MODE_CLASS = "inline-flex h-5 items-center font-mono text-[11px] leading-none text-text-muted";

type Badge = NonNullable<BoardCard["badge"]>;

/** Each badge's lamp (the run-state signature) and its text. */
const BADGE_LAMP: Readonly<Record<Badge, RunLampState>> = {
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
};
const TESTING = "Testing…";
const REVIEWING_STARTING = "Reviewing…";
/** A starting "Set up e2e for this project" run (an agent turn, not a test). */
const SETTING_UP = "Setting up e2e…";
const BADGE_TEXT: Readonly<Record<Exclude<Badge, "queued">, string>> = {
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
};

/** The card's run state (a lamp and muted text), its mode tag and its image count: text only, nothing interactive. */
export const CardBadges = memo(function CardBadges({
  badge,
  queuePosition,
  permissionMode,
  imageCount,
  failureReason,
  waitingFor,
  testsPassed = null,
  liveKind = null,
  testing = false,
}: {
  badge: BoardCard["badge"];
  queuePosition: number | null;
  permissionMode: BoardCard["permissionMode"];
  imageCount: number;
  failureReason: BoardCard["failureReason"];
  waitingFor: BoardCard["waitingFor"];
  /** A Done card's passing suite run: "Tests passed", the count and the duration. */
  testsPassed?: BoardCard["testsPassed"];
  /** The live run's kind: a starting `setup` run is not a test. */
  liveKind?: BoardCard["liveKind"];
  /** The card is in Test (e2e): a start there is a test request (`Testing…`), not an agent's. */
  testing?: boolean;
}) {
  if (badge === null && permissionMode === "auto" && imageCount === 0 && testsPassed === null) return null;
  const failedTone = badge === "failed" || badge === "tests-failed" || badge === "test-error" || badge === "review-error";
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      {badge !== null ? (
        <span data-testid="card-badge" data-kind={badge} className={cn(STATE_CLASS, failedTone && "text-danger")}>
          <RunLamp state={BADGE_LAMP[badge]} aria-hidden="true" />
          {badge === "queued"
            ? queuePosition === null
              ? "Queued"
              : `Queued #${queuePosition}`
            : badge === "starting" && liveKind === "setup"
              ? SETTING_UP
              : badge === "starting" && liveKind === "review"
                ? REVIEWING_STARTING
                : badge === "starting" && testing
                  ? TESTING
                  : BADGE_TEXT[badge]}
        </span>
      ) : null}
      {badge === "queued" && waitingFor === "account-login" ? (
        <span data-testid="card-waiting-for" data-kind="account-login" className={cn(STATE_CLASS, "text-warn")}>
          {WAITING_FOR_LOGIN}
        </span>
      ) : null}
      {badge === "queued" && waitingFor === "test-run" ? (
        <span data-testid="card-waiting-for" data-kind="test-run" className={STATE_CLASS}>
          {WAITING_FOR_TEST_RUN_COPY}
        </span>
      ) : null}
      {badge === "failed" && failureReason === "account-login-required" ? (
        <span data-testid="card-account-badge" className={cn(STATE_CLASS, "text-danger")}>
          {ACCOUNT_NEEDS_LOGIN}
        </span>
      ) : null}
      {testsPassed !== null ? (
        <span data-testid="card-tests-passed" className={STATE_CLASS}>
          {TESTS_PASSED_COPY}
          <span className="font-mono">{passedMeta(testsPassed.passed, testsPassed.durationMs)}</span>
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
