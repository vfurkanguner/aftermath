import {
  type CardAttention,
  type CardDetail,
  type FindingRound,
  findingRounds,
  needsYouOf,
  type PreviousFindingStatus,
  type ReviewFinding,
} from "@aftermath/contracts";

/*
 * `board_card_status` (2026-12-07, "Needs you"): one card's state for a chat, read-only, so a
 * chat answers "what is going on with X?" without reading the database. Pure: built from the
 * card's `CardDetail` (what the drawer shows), its stored attention and the rounds limit.
 * Agent-written text (review summary and findings, test names and messages) is passed through as
 * data; long lists are capped so the result stays small.
 */

/** Findings, test failures and activity lines the status carries at most. */
export const STATUS_FINDINGS_MAX = 20;
export const STATUS_FAILURES_MAX = 10;
export const STATUS_ACTIVITY_MAX = 15;

export interface CardStatus {
  readonly id: string;
  /** Card keys: "AFT-12" (absent from a card read before 0081). */
  readonly key?: string;
  readonly title: string;
  readonly column: CardDetail["card"]["column"];
  /** The card's live state as the board shows it (`running`, `queued`, an attention, …); null: idle. */
  readonly badge: CardDetail["card"]["badge"];
  /**
   * AFT-527: with the `queued` badge, what its run waits for (`BoardCard.waitingFor`: `agent-slot`,
   * `rate-limit`, `retry`, `account-login`, `dispatch-hold`, `thread-busy`, `dispatcher`, ...) and,
   * for a retry or a rate limit, until when. Absent otherwise.
   */
  readonly waitingFor?: NonNullable<CardDetail["card"]["waitingFor"]>;
  readonly retryAt?: string;
  /** AFT-596: with `waitingFor: "service"`: which service its tests need is down. */
  readonly serviceDown?: string;
  /** AFT-632: with `waitingFor: "machine-load"`: why the machine holds its suite ("memory pressure (…)"). */
  readonly machineLoad?: string;
  /** The stored attention flag (it may sit under a live badge); null: none. */
  readonly attention: CardAttention | null;
  /** The attention's message (`last_error`). */
  readonly attentionMessage: string | null;
  /** Whether it waits for the owner, why, and the action that unblocks it; null: it does not. */
  readonly needsYou: { readonly kind: string; readonly reason: string; readonly action: string } | null;
  readonly rounds: { readonly used: number; readonly max: number };
  readonly review: {
    readonly state: string;
    readonly verdict: "approve" | "changes" | null;
    readonly summary: string | null;
    readonly error: string | null;
    readonly endedAt: string | null;
    readonly findings: ReadonlyArray<{
      readonly severity: ReviewFinding["severity"];
      readonly location: string | null;
      readonly text: string;
      readonly round: FindingRound;
    }>;
    readonly findingsOmitted: number;
    /** How the last review checked each finding of the review before it. */
    readonly previous: ReadonlyArray<{ readonly finding: number; readonly status: PreviousFindingStatus; readonly note: string | null }>;
  } | null;
  readonly tests: {
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly durationMs: number;
    readonly failures: ReadonlyArray<{ readonly name: string; readonly message: string }>;
  } | null;
  readonly sandboxSkipped: number;
  /** Risk policy: the card's level and why (null: not read yet, nothing raised). */
  readonly risk: { readonly level: string; readonly reasons: ReadonlyArray<string>; readonly raisedByOwner: boolean } | null;
  /** Card fields: its priority (and the one aging raised it to), its type (null: not set) and a bug's regression test. */
  readonly priority: string;
  readonly agedPriority?: string;
  readonly type: string | null;
  readonly bugTest?: { readonly testFile: string; readonly testName: string; readonly recordedAt: string } | null;
  /** AFT-609: the card's acceptance tests, whether the owner approved them, and whether the owner's gate waits for that OK. */
  readonly acceptance?: {
    readonly tests: ReadonlyArray<{ readonly file: string; readonly name: string; readonly kind: string }>;
    readonly approved: boolean;
    readonly waitsForOwnerOk: boolean;
  };
  readonly merge: CardDetail["card"]["merge"];
  readonly progress: string | null;
  /** Newest last, at most `STATUS_ACTIVITY_MAX`. */
  readonly recentActivity: ReadonlyArray<{ readonly at: string; readonly text: string }>;
}

const locationOf = (f: ReviewFinding): string | null =>
  f.file === undefined ? null : f.line === undefined ? f.file : `${f.file}:${f.line}`;

export const cardStatusOf = (
  detail: CardDetail,
  stored: { readonly attention: CardAttention | null; readonly maxRounds: number },
): CardStatus => {
  const card = detail.card;
  const needs = needsYouOf(card, stored.maxRounds);
  const review = detail.review;
  const report = review?.report ?? null;
  const rounds = report === null ? [] : findingRounds(report);
  const tests = detail.testReport;
  return {
    id: card.id,
    ...(card.key === undefined ? {} : { key: card.key }),
    title: card.title,
    column: card.column,
    badge: card.badge,
    ...(card.waitingFor === null ? {} : { waitingFor: card.waitingFor }),
    ...(card.retryAt === null ? {} : { retryAt: card.retryAt }),
    ...(card.serviceDown === undefined ? {} : { serviceDown: card.serviceDown }),
    ...(card.machineLoad === undefined ? {} : { machineLoad: card.machineLoad }),
    attention: stored.attention,
    attentionMessage: stored.attention === null ? null : detail.lastError,
    needsYou: needs === null ? null : { kind: needs.kind, reason: needs.reason, action: needs.actionLabel },
    rounds: { used: detail.autoRounds, max: stored.maxRounds },
    review:
      review === null
        ? null
        : {
            state: review.state,
            verdict: report?.verdict ?? null,
            summary: report?.summary ?? null,
            error: review.error,
            endedAt: review.endedAt,
            findings: (report?.findings ?? []).slice(0, STATUS_FINDINGS_MAX).map((f, i) => ({
              severity: f.severity,
              location: locationOf(f),
              text: f.text,
              round: rounds[i] ?? "new",
            })),
            findingsOmitted: Math.max(0, (report?.findings.length ?? 0) - STATUS_FINDINGS_MAX),
            previous: (report?.previous ?? []).map((p) => ({ finding: p.finding, status: p.status, note: p.note ?? null })),
          },
    tests:
      tests === null
        ? null
        : {
            passed: tests.passed,
            failed: tests.failed,
            skipped: (tests.skipped?.length ?? 0) + (tests.skippedOmitted ?? 0),
            durationMs: tests.durationMs,
            failures: tests.failures.slice(0, STATUS_FAILURES_MAX).map((f) => ({ name: f.name, message: f.message })),
          },
    sandboxSkipped: detail.sandboxSkips?.count ?? 0,
    risk:
      card.risk === undefined
        ? null
        : { level: card.risk.level, reasons: card.risk.reasons, raisedByOwner: card.risk.raised !== null && card.risk.raised === card.risk.level && card.risk.computed !== card.risk.level },
    priority: card.priority ?? "medium",
    ...(card.agedPriority === undefined ? {} : { agedPriority: card.agedPriority }),
    type: card.type ?? null,
    ...(card.type === "bug"
      ? {
          bugTest:
            card.bugProof === undefined
              ? null
              : { testFile: card.bugProof.testFile, testName: card.bugProof.testName, recordedAt: card.bugProof.recordedAt },
        }
      : {}),
    ...(card.acceptance === undefined && card.acceptanceGate !== true
      ? {}
      : {
          acceptance: {
            tests: (card.acceptance?.tests ?? []).map((t) => ({ file: t.file, name: t.name, kind: t.kind })),
            approved: card.acceptance?.approvedAt != null,
            waitsForOwnerOk: card.acceptanceGate === true,
          },
        }),
    merge: card.merge,
    progress: detail.progress,
    recentActivity: detail.activity.slice(-STATUS_ACTIVITY_MAX).map((a) => ({ at: a.at, text: a.text })),
  };
};
