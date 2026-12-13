import { BOARD_COLUMN_LABELS, type BoardCard, type CardDetail, type CardRunSummary } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";
import type { RunLampState } from "@/components/run-lamp";
import { BADGE_LAMP, badgeText } from "../badge-view";

/*
 * UI 5 (owner request 2026-12-08): what the card drawer's header says about the card in one line
 * (its column, its state, and how long or how far), which tab it opens on, and which one action
 * it offers first. Pure: the drawer's parts only draw these.
 */

/** The drawer's five tabs (UI v2: Overview · Comments · Review · Tests · Activity). */
export const DRAWER_TABS = ["overview", "comments", "review", "tests", "activity"] as const;
export type DrawerTab = (typeof DRAWER_TABS)[number];
export const DRAWER_TAB_LABEL: Readonly<Record<DrawerTab, string>> = {
  overview: "Overview",
  comments: "Comments",
  review: "Review",
  tests: "Tests",
  activity: "Activity",
};

/** Each run state's tone: work going on is the accent, the owner's turn a warning. */
export const LAMP_TONE: Readonly<Record<RunLampState, StatusTone>> = {
  running: "running",
  queued: "neutral",
  "needs-you": "warning",
  failed: "danger",
  idle: "neutral",
};

export const IDLE = "Idle";

export interface DrawerStatus {
  readonly column: string;
  /** The run state's words ("Running", "Rounds used up"); `Idle` at rest. */
  readonly state: string;
  readonly tone: StatusTone;
  readonly lamp: RunLampState;
  /** After the state: how long the live run has run ("12 m") or the rounds used ("rounds 3/3"). */
  readonly extra: string | null;
}

/** "just started", "12 m", "1 h 5 m". */
export const elapsedText = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 60_000) return "just started";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} m`;
};

/** The live run's start (the newest running run), when one runs. */
export const liveRunStart = (runs: ReadonlyArray<CardRunSummary>): string | null =>
  runs.find((r) => r.state === "running")?.startedAt ?? null;

/** A failed run's state in the header: "1 of 7 specs failed" (flaky and skipped tests are not counted). */
export const specsFailedText = (report: Pick<NonNullable<CardDetail["testReport"]>, "passed" | "failed">): string =>
  `${report.failed} of ${report.passed + report.failed} ${report.passed + report.failed === 1 ? "spec" : "specs"} failed`;

/**
 * The header's status line. `report`: the card's test report, so a card whose tests failed says
 * how many ("1 of 7 specs failed") instead of the badge's words.
 */
export const drawerStatus = (
  card: Pick<BoardCard, "column" | "badge" | "queuePosition" | "liveKind">,
  runs: ReadonlyArray<CardRunSummary>,
  rounds: { readonly used: number; readonly max: number },
  now: number,
  report: CardDetail["testReport"] | null = null,
): DrawerStatus => {
  const column = BOARD_COLUMN_LABELS[card.column];
  if (card.badge === null) {
    return { column, state: IDLE, tone: card.column === "done" ? "success" : "neutral", lamp: "idle", extra: null };
  }
  const lamp = BADGE_LAMP[card.badge];
  const failedText = card.badge === "tests-failed" && report !== null && report.failed > 0 ? specsFailedText(report) : null;
  const state = failedText ?? badgeText({
    badge: card.badge,
    queuePosition: card.queuePosition,
    liveKind: card.liveKind,
    testing: card.column === "test",
  });
  const start = lamp === "running" ? liveRunStart(runs) : null;
  const extra =
    card.badge === "rounds-exhausted"
      ? `rounds ${rounds.used}/${rounds.max}`
      : start !== null
        ? elapsedText(now - Date.parse(start))
        : null;
  return { column, state, tone: LAMP_TONE[lamp], lamp, extra };
};

const REVIEW_BADGES: ReadonlySet<string> = new Set(["reviewing", "review-error", "rounds-exhausted", "rule-file"]);
const TEST_BADGES: ReadonlySet<string> = new Set(["tests-failed", "test-error"]);

/**
 * The tab the drawer opens on (until the owner picks one): the one that explains the card's
 * state. A review's verdict for a card in Review or stuck on its rounds; the report for a card in
 * Test or whose tests failed; else the card itself.
 */
export const defaultTab = (
  card: Pick<BoardCard, "column" | "badge">,
  detail: Pick<CardDetail, "review" | "testReport"> | null,
): DrawerTab => {
  const badge = card.badge ?? "";
  if (TEST_BADGES.has(badge)) return "tests";
  if (REVIEW_BADGES.has(badge)) return "review";
  if (card.column === "test") return "tests";
  if (card.column === "review" && detail?.review != null) return "review";
  return "overview";
};

/**
 * The tab the drawer settles on when it opens, picked once: null while the card or its detail is
 * still being read (`loaded`: the detail came, or failed to). After that a state change (a run ends
 * with failed tests, the card moves to Review) never switches tabs under the owner's typing.
 */
export const openingTab = (
  card: Pick<BoardCard, "column" | "badge"> | undefined,
  detail: Pick<CardDetail, "review" | "testReport"> | null,
  loaded: boolean,
): DrawerTab | null => (card === undefined || !loaded ? null : defaultTab(card, detail));

/** The Review tab's count chip: an approved review's findings are nits, not a warning. */
export const reviewCountTone = (verdict: "approve" | "changes" | null | undefined): StatusTone =>
  verdict === "changes" ? "warning" : "neutral";

/**
 * The Tests tab's count: the failures of the report it lists. A card in test-error lists no report
 * (the error replaces it), so it counts none.
 */
export const testsCount = (badge: BoardCard["badge"] | undefined, report: CardDetail["testReport"] | undefined): number =>
  badge === "test-error" ? 0 : (report?.failed ?? 0);

/** The Runs list's state badge, in the drawer's own words. */
export const RUN_STATE_LABEL: Readonly<Record<CardRunSummary["state"], string>> = {
  pending: "Pending",
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  interrupted: "Interrupted",
  stopped: "Stopped",
  cancelled: "Cancelled",
};

/** The actions the drawer can offer now (`useCardDrawer`'s, plus Merge). */
export interface DrawerActionSet {
  readonly canResumeNow: boolean;
  readonly canResume: boolean;
  readonly canRetryReview: boolean;
  readonly canRunTests: boolean;
  readonly canMerge: boolean;
  readonly canStop: boolean;
  readonly canRemoveWorktree: boolean;
}

export type DrawerAction = "resume-now" | "resume" | "retry-review" | "run-tests" | "merge" | "stop" | "remove-worktree";

const PRIMARY_ORDER: ReadonlyArray<readonly [DrawerAction, keyof DrawerActionSet]> = [
  ["resume-now", "canResumeNow"],
  ["resume", "canResume"],
  ["retry-review", "canRetryReview"],
  ["run-tests", "canRunTests"],
  ["merge", "canMerge"],
  ["stop", "canStop"],
  ["remove-worktree", "canRemoveWorktree"],
];

/** The one action shown as the header's button: the first that applies, in this order. */
export const primaryAction = (set: DrawerActionSet): DrawerAction | null =>
  PRIMARY_ORDER.find(([, key]) => set[key])?.[0] ?? null;

/** The actions that apply besides the primary one (they go in the `…` menu). */
export const secondaryActions = (set: DrawerActionSet): ReadonlyArray<DrawerAction> => {
  const primary = primaryAction(set);
  return PRIMARY_ORDER.filter(([action, key]) => set[key] && action !== primary).map(([action]) => action);
};
