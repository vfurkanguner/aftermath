import { PLAN_TOOL, PUSH_COPY, QUESTION_TOOL, type PushKind } from "@aftermath/contracts";
import { Cause, Duration, Effect, Semaphore, Stream } from "effect";
import type { PushTarget } from "../db/push.js";
import type { PushMessage } from "./apns.js";

/*
 * The phone notifier (iPhone spec §6.5). It hears the chat service's activity and the board's
 * changes and pushes to every live, registered phone whose account may see the project
 * (`granted`, the same grants the RPCs and `filters.ts` apply) and whose switch is on:
 *
 * - approval: every approval request;
 * - approval-resolved: the same collapse id, to the phones that got the request, so the stale
 *   prompt is replaced by "Answered";
 * - turn-finished / turn-failed: only to a phone with no live `SubscribeThread` on that thread;
 * - card-stuck: a card's attention flag set (any flag), once per set — cleared and set again
 *   notifies again — or the watchdog stopping its turn.
 *
 * The flagged cards present at boot are remembered without a push. Lookups and deliveries run one
 * event at a time; a failure is logged by tag and never stops the next event.
 */

export interface ThreadInfo {
  /** Not shared: the owner's phones and its starter's (`startedBy`, an account) only. */
  readonly isPrivate?: boolean | undefined;
  readonly startedBy?: string | undefined;
  readonly projectId: string;
  readonly projectName: string | undefined;
  /** The card's title for a card thread, else the thread's. */
  readonly title: string;
  readonly cardId: string | undefined;
}

export interface FlaggedCard {
  readonly cardId: string;
  readonly projectId: string;
  readonly projectName: string | undefined;
  readonly title: string;
  readonly threadId: string | null;
  readonly attention: string;
}

/** What the notifier hears from the chat service (a subset of `ThreadActivity`). */
export type PushActivity =
  | { readonly type: "approval-requested"; readonly threadId: string; readonly requestId: string; readonly toolName: string; readonly input?: unknown; readonly at: number }
  | { readonly type: "approval-resolved"; readonly threadId: string; readonly requestId: string }
  | {
      readonly type: "turn-ended";
      readonly threadId: string;
      readonly turnId: string;
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly interruptReason?: string | undefined;
      readonly at: number;
    }
  | { readonly type: string };

export interface PushNotifierDeps {
  readonly host: Effect.Effect<{ readonly hostId: string; readonly hostName: string } | undefined>;
  readonly targets: Effect.Effect<readonly PushTarget[]>;
  readonly deliver: (target: PushTarget, message: PushMessage) => Effect.Effect<unknown>;
  readonly granted: (accountId: string, isOwner: boolean, projectId: string) => Effect.Effect<boolean>;
  readonly isWatching: (deviceId: string, threadId: string) => boolean;
  readonly threadInfo: (threadId: string) => Effect.Effect<ThreadInfo | undefined>;
  /** Cards with an attention flag, in one project or (`"*"`) all. */
  readonly flaggedCards: (projectId: string) => Effect.Effect<readonly FlaggedCard[]>;
  readonly lastReply: (threadId: string, turnId: string) => Effect.Effect<string | null>;
  /** Settings › General › "Also on your iPhone": off, the owner's own phones get no new push. */
  readonly ownerPhones?: () => boolean;
  readonly now?: () => number;
}

/** The board's "every project" signal (`KanbanEngine`'s `ALL_PROJECTS`). */
export const ALL_PROJECTS = "*";
/** Approvals whose recipients are remembered for the resolution (oldest dropped past this). */
const REMEMBERED_APPROVALS = 256;
const REPLY_SNIPPET = 140;
/** Phones one event delivers to at once. */
const DELIVERY_CONCURRENCY = 4;
/**
 * Board signals arrive in bursts: one flagged-cards read per window, which opens at a window's first
 * signal — so a steady stream of signals (a busy board) still reads at least this often.
 */
export const BOARD_COALESCE_MS = 250;
const SUMMARY_MAX = 80;

const log = (line: string) => Effect.sync(() => console.error(`[push] ${line}`));

/** A one-line "Bash `npm test`" from a tool's input: its command, path or pattern when it has one. */
export const approvalWhat = (toolName: string, input: unknown): string => {
  const fields = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const detail = ["command", "file_path", "path", "url", "pattern", "description"].map((k) => fields[k]).find((v): v is string => typeof v === "string" && v.trim() !== "");
  if (detail === undefined) return toolName;
  const line = detail.split("\n")[0]!.trim();
  return `${toolName} \`${line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX - 1)}…` : line}\``;
};

const titleOf = (info: { readonly projectName: string | undefined; readonly title: string }) =>
  info.projectName === undefined ? info.title : `${info.projectName} · ${info.title}`;

const reads = (t: PushTarget, info: ThreadInfo): boolean => t.isOwner || info.isPrivate !== true || t.accountId === info.startedBy;

export const makePushNotifier = (deps: PushNotifierDeps) => {
  const now = deps.now ?? Date.now;
  /** Not asked for a resolution: a prompt already on the phone is still cleared once answered. */
  const phoneOn = (t: PushTarget): boolean => !t.isOwner || deps.ownerPhones?.() !== false;
  /** requestId → the devices its push went to. */
  const approvalRecipients = new Map<string, Set<string>>();
  /** cardId → the attention flag it was last seen with. */
  const flagged = new Map<string, string>();
  /** Cards the watchdog's stop already pushed "Card stuck" for. */
  const watchdogNotified = new Set<string>();

  /** Sends `message` to every target that passes `want` and may see `projectId`. */
  const fanOut = (projectId: string, want: (t: PushTarget) => boolean, message: (host: { hostId: string; hostName: string }) => PushMessage) =>
    Effect.gen(function* () {
      const host = yield* deps.host;
      if (host === undefined) return [] as string[];
      const allowed: PushTarget[] = [];
      for (const target of yield* deps.targets) {
        if (want(target) && (yield* deps.granted(target.accountId, target.isOwner, projectId))) allowed.push(target);
      }
      // A few phones at once: one slow APNs answer never holds up the others (or the next event long).
      yield* Effect.forEach(allowed, (target) => deps.deliver(target, message(host)), { concurrency: DELIVERY_CONCURRENCY, discard: true });
      return allowed.map((t) => t.deviceId);
    });

  const base = (host: { hostId: string; hostName: string }, kind: PushKind, info: ThreadInfo | FlaggedCard, threadId: string | undefined) => ({
    kind,
    hostId: host.hostId,
    hostName: host.hostName,
    projectName: info.projectName,
    threadId,
    threadTitle: info.title,
    cardId: info.cardId,
    title: titleOf(info),
    ts: now(),
  });

  const onApproval = (a: Extract<PushActivity, { type: "approval-requested" }>) =>
    Effect.gen(function* () {
      const info = yield* deps.threadInfo(a.threadId);
      if (info === undefined) return;
      // A question or a plan needs more than yes/no: the phone opens it instead of offering buttons.
      const asks = a.toolName === QUESTION_TOOL ? ("question" as const) : a.toolName === PLAN_TOOL ? ("plan" as const) : undefined;
      const body =
        asks === "question" ? PUSH_COPY.needsAnswer : asks === "plan" ? PUSH_COPY.needsPlan : PUSH_COPY.needsApproval.replace("{what}", approvalWhat(a.toolName, a.input));
      const sent = yield* fanOut(info.projectId, (t) => reads(t, info) && phoneOn(t) && t.prefs.approvals, (host) => ({
        ...base(host, "approval", info, a.threadId),
        requestId: a.requestId,
        ...(asks === undefined ? {} : { asks }),
        body,
      }));
      if (sent.length === 0) return;
      approvalRecipients.set(a.requestId, new Set(sent));
      while (approvalRecipients.size > REMEMBERED_APPROVALS) {
        const oldest = approvalRecipients.keys().next();
        if (oldest.done === true) break;
        approvalRecipients.delete(oldest.value);
      }
    });

  const onResolved = (a: Extract<PushActivity, { type: "approval-resolved" }>) =>
    Effect.gen(function* () {
      const recipients = approvalRecipients.get(a.requestId);
      if (recipients === undefined) return;
      approvalRecipients.delete(a.requestId);
      const info = yield* deps.threadInfo(a.threadId);
      if (info === undefined) return;
      // Still checked against the grants: an ungranted account hears nothing more of the project.
      yield* fanOut(info.projectId, (t) => reads(t, info) && recipients.has(t.deviceId), (host) => ({
        ...base(host, "approval-resolved", info, a.threadId),
        requestId: a.requestId,
        body: PUSH_COPY.answered,
      }));
    });

  const cardStuck = (card: FlaggedCard) =>
    fanOut(card.projectId, (t) => phoneOn(t) && t.prefs.cards, (host) => ({
      ...base(host, "card-stuck", card, card.threadId ?? undefined),
      body: PUSH_COPY.cardStuck.replace("{title}", card.title),
    })).pipe(Effect.asVoid);

  const onTurnEnded = (a: Extract<PushActivity, { type: "turn-ended" }>) =>
    Effect.gen(function* () {
      if (a.outcome === "interrupted") {
        // The watchdog stopped a card's turn: the card is stuck — once, however often it is retried
        // and hit again, until a turn of it completes or its attention flag is set and cleared.
        if (a.interruptReason === undefined || !a.interruptReason.startsWith("watchdog")) return;
        const info = yield* deps.threadInfo(a.threadId);
        if (info?.cardId === undefined || watchdogNotified.has(info.cardId) || flagged.has(info.cardId)) return;
        watchdogNotified.add(info.cardId);
        return yield* cardStuck({ cardId: info.cardId, projectId: info.projectId, projectName: info.projectName, title: info.title, threadId: a.threadId, attention: a.interruptReason });
      }
      const info = yield* deps.threadInfo(a.threadId);
      if (info === undefined) return;
      const kind: PushKind = a.outcome === "completed" ? "turn-finished" : "turn-failed";
      if (info.cardId !== undefined) {
        if (kind === "turn-finished") watchdogNotified.delete(info.cardId);
        // A card's failed run is retried or flagged by the board; the flag is the one push ("Card stuck").
        else return;
      }
      const reply = kind === "turn-finished" ? yield* deps.lastReply(a.threadId, a.turnId) : null;
      const snippet = reply === null ? null : reply.replace(/\s+/g, " ").trim();
      const body =
        kind === "turn-failed"
          ? PUSH_COPY.turnFailed
          : snippet === null || snippet === ""
            ? PUSH_COPY.turnFinished
            : `${PUSH_COPY.turnFinished}: ${snippet.length > REPLY_SNIPPET ? `${snippet.slice(0, REPLY_SNIPPET - 1)}…` : snippet}`;
      yield* fanOut(info.projectId, (t) => reads(t, info) && phoneOn(t) && t.prefs.turns && !deps.isWatching(t.deviceId, a.threadId), (host) => ({ ...base(host, kind, info, a.threadId), body }));
    });

  /**
   * Re-reads the flagged cards (every project: the set is small, and a card may change project): a
   * newly set flag pushes once; a cleared one is forgotten, so setting it again pushes again.
   */
  const onBoardChange = (_projectId: string) =>
    Effect.gen(function* () {
      const cards = yield* deps.flaggedCards(ALL_PROJECTS);
      const seen = new Set(cards.map((c) => c.cardId));
      for (const cardId of [...flagged.keys()]) {
        if (seen.has(cardId)) continue;
        flagged.delete(cardId);
        // Cleared: the card is the owner's again, so a later watchdog hit is news.
        watchdogNotified.delete(cardId);
      }
      for (const card of cards) {
        const before = flagged.get(card.cardId);
        flagged.set(card.cardId, card.attention);
        // The watchdog already said this card is stuck: its flag is the same news.
        if (before === undefined && !watchdogNotified.has(card.cardId)) yield* cardStuck(card);
      }
    });

  /**
   * Metrics 2: the daily board report (coalesced): to the owner's phones only (it carries $), under
   * their cards switch, once per phone whatever the number of projects it covers.
   */
  const boardReport = (notice: { readonly title: string; readonly body: string; readonly projectIds: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const host = yield* deps.host;
      if (host === undefined) return;
      const owners = (yield* deps.targets).filter((t) => t.isOwner && t.prefs.cards);
      yield* Effect.forEach(
        owners,
        (target) =>
          deps.deliver(target, {
            kind: "board-report",
            hostId: host.hostId,
            hostName: host.hostName,
            title: notice.title,
            body: notice.body,
            ts: now(),
          }),
        { concurrency: DELIVERY_CONCURRENCY, discard: true },
      );
    });

  /** The flags present at boot: remembered, not pushed. */
  const seed = Effect.gen(function* () {
    for (const card of yield* deps.flaggedCards(ALL_PROJECTS)) flagged.set(card.cardId, card.attention);
  });

  const onActivity = (a: PushActivity): Effect.Effect<void> => {
    switch (a.type) {
      case "approval-requested":
        return onApproval(a as Extract<PushActivity, { type: "approval-requested" }>);
      case "approval-resolved":
        return onResolved(a as Extract<PushActivity, { type: "approval-resolved" }>);
      case "turn-ended":
        return onTurnEnded(a as Extract<PushActivity, { type: "turn-ended" }>);
      default:
        return Effect.void;
    }
  };

  return { onActivity, onBoardChange, seed, boardReport, stats: () => ({ approvals: approvalRecipients.size, flagged: flagged.size }) };
};

const guarded =
  (tag: string) =>
  <E, R>(effect: Effect.Effect<void, E, R>): Effect.Effect<void, never, R> =>
    effect.pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : log(`notifier: ${tag} failed`))));

/** Runs the notifier on its inputs until the scope closes (one event at a time). */
export const runPushNotifier = (
  deps: PushNotifierDeps,
  inputs: { readonly activity: Stream.Stream<PushActivity>; readonly boardChanges: Stream.Stream<string> },
) =>
  Effect.gen(function* () {
    const notifier = makePushNotifier(deps);
    const lock = yield* Semaphore.make(1);
    const locked = (effect: Effect.Effect<void>) => Semaphore.withPermit(lock, effect);
    yield* notifier.seed.pipe(guarded("seed"));
    const boardReport = (notice: Parameters<typeof notifier.boardReport>[0]) => locked(notifier.boardReport(notice).pipe(guarded("report")));
    yield* Stream.runForEach(inputs.activity, (a) => locked(notifier.onActivity(a).pipe(guarded("activity")))).pipe(Effect.forkScoped);
    // Every board signal re-reads the flagged cards: a window's signals are one read. Not a debounce:
    // that waits for a quiet spell, which a busy board never has, and a new flag's push would wait too.
    yield* Stream.runForEach(inputs.boardChanges.pipe(Stream.groupedWithin(Number.MAX_SAFE_INTEGER, Duration.millis(BOARD_COALESCE_MS))), (ps) =>
      locked(notifier.onBoardChange(ps.at(-1) ?? ALL_PROJECTS).pipe(guarded("board"))),
    ).pipe(Effect.forkScoped);
    return { ...notifier, boardReport };
  });
