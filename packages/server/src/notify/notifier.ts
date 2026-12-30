import {
  type AppSettings,
  boardNoticeEnabled,
  type NotifyKind,
  type RemoteNotification,
  type SERVER_TO_SHELL,
  type SHELL_TO_SERVER,
  type ShellEvent,
  type TurnFailureReason,
} from "@aftermath/contracts";
import { Cause, Context, Duration, Effect, Fiber, Layer, Option, PubSub, Scope, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { SettingsService } from "../settings/settings-service.js";
import type { BoardNotice } from "./board-notices.js";
import { boardNoticeText, type NotificationText, type NotificationTextKind, notificationText, remoteConnectedText, replyText, remoteThreadText, summaryText, testText } from "./copy.js";
import { Presence } from "./presence.js";
import { ShellPort } from "./shell-port.js";

/*
 * The notifier (spec §10.6 rulings 2-5). It hears thread events (an injected `NotifyInput`
 * stream), the main's window state, clicks and closes (`ShellPort`), panel presence and the
 * settings, and posts `notify` / `notify-close` to the main. Rules, in order, per event:
 *   1. the kind's settings switch (and the master switch): a disabled kind is dropped before it
 *      can count toward anything;
 *   2. visibility (`when`);
 *   3. one live notification per thread: a completed/failed event within the cooldown of the
 *      thread's last turn end is dropped (approvals neither consume nor obey the cooldown), but
 *      it still closes the thread's open approval notification (that turn is over); an accepted
 *      event closes the thread's live notification first;
 *   4. the sliding window: past `NOTIFY_MAX_PER_WINDOW` shown in `NOTIFY_WINDOW_MS`, the event is
 *      counted into a pending summary, shown when the oldest leaves the window (counts only, no
 *      target). The summary is cancelled when the window becomes focused and visible or the
 *      master switch turns off; a kind switched off leaves the count, a resolved approval too,
 *      so the summary only ever counts what the switches allow when it is sent;
 *   5. post with a fresh id and remember its click target (LRU, TTL).
 * All state changes run under one lock, so the input streams and the timers never interleave.
 * Held memory: at most two timer fibers — the summary (only while a summary is pending) and the
 * target prune (only while a target is held) — at most `NOTIFY_TARGETS_MAX` targets (released on
 * close, click, the main's `notification-closed`, replacement, eviction, or after
 * `NOTIFY_TARGET_TTL_MS`), and the window and cooldown entries, pruned on every event. An idle
 * app therefore drains `notify.timers` and `notify.targets` to 0. The standalone server
 * (`ShellPort.connected === false`) drains its events and never notifies.
 * Logs carry reason tags and counts only.
 */

export const NOTIFY_WINDOW_MS = 10_000;
export const NOTIFY_MAX_PER_WINDOW = 4;
/** Completed and failed only; an approval always replaces. */
export const NOTIFY_THREAD_COOLDOWN_MS = 3_000;
/** Click targets kept (LRU). */
export const NOTIFY_TARGETS_MAX = 64;
/** A click target older than this is released (a later click on it is ignored, quietly). */
export const NOTIFY_TARGET_TTL_MS = 15 * 60_000;

/** Clicks waiting for a slow `WatchShellEvents` reader; older ones slide out. */
const SHELL_EVENTS_CAPACITY = 16;
/** AFT-657: a click waits this long for the window it opens; later it would surprise the owner. */
export const SHELL_EVENT_HOLD_MS = 60_000;

/**
 * The notifier's input (pre-flight A19). Task 5 feeds it from the chat service's activity:
 * `at` is the epoch-ms time the terminal event was persisted (the latency clock), `reason` the
 * turn's failure reason, `origin` who started the turn (a card's board run moves it to Review).
 * Task 5 should also emit `approval-resolved` for every approval still pending when a turn ends.
 */
export type NotifyInput =
  | {
      readonly type: "approval-requested";
      readonly threadId: string;
      readonly toolCallId: string;
      /** Claude asks the owner a question (`AskUserQuestion`) or to review its plan (`ExitPlanMode`), not for a permission. */
      readonly asks?: "question" | "plan";
      readonly at: number;
    }
  | { readonly type: "approval-resolved"; readonly threadId: string; readonly toolCallId: string }
  | {
      readonly type: "turn-ended";
      readonly threadId: string;
      /** The turn that ended: a finished turn's notification quotes its last reply. */
      readonly turnId?: string;
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly reason?: TurnFailureReason;
      /** `agent`: an unprompted turn (the agent answering its own background work). */
      readonly origin?: "owner" | "board" | "agent";
      readonly at: number;
      /** R9-8d: the turn made or repointed a nested git repository; notified like an approval. */
      readonly nestedRepo?: "added" | "unchecked";
    };

export interface NotifierParams {
  /** Read continuously (also in standalone mode), so a producer never stalls on the notifier. */
  readonly events: Stream.Stream<NotifyInput>;
  /** The account's display name (from the account service, in memory). */
  readonly accountName: (accountId: string) => string | undefined;
}

export interface NotifierShape {
  /**
   * Notification clicks and menu bar items to act on (`WatchShellEvents`); emits only on a click.
   * AFT-657: one made while no page listens (the window is closed) goes to the page that opens next.
   */
  readonly shellEvents: Stream.Stream<ShellEvent>;
  /** AFT-636: owner-scoped notifications forwarded to the owner's connected remote Mac windows. */
  readonly remoteNotifications: Stream.Stream<RemoteNotification>;
  /** `SendTestNotification`: fixed text, bypasses visibility and the window, not the master switch. */
  readonly sendTest: Effect.Effect<void>;
  /** Remote access (Task 10): `{deviceName} connected`, to the host's present owner (the master switch applies). */
  /** `byAccount`: a phone admitted by its Aftermath account just now (spec 2026-12-11). */
  readonly remoteConnected: (deviceName: string, accountName: string, byAccount?: boolean) => Effect.Effect<void>;
  /**
   * Remote access (fix round 1, I1): a thread on an open remote host asks for an approval or ended
   * its turn. The kind switches apply; it shows while this app is in the background (or always, when
   * the owner chose "always").
   */
  readonly remoteThread: (activity: { readonly kind: "approval" | "turn-finished"; readonly hostName: string; readonly title: string; readonly projectName: string }) => Effect.Effect<void>;
  /**
   * "Needs you" (2026-12-07): a board notice (already coalesced by `BoardNoticeTracker`). Its
   * switch (`boardNoticeEnabled`) and `when` apply; a click opens the card's chat when it has one.
   * Shown beside any chat's live notification, never replacing it.
   */
  readonly boardNotice: (notice: BoardNotice) => Effect.Effect<void>;
  /**
   * Metrics 2: the daily board report's one notification (already coalesced across projects by
   * `report-notices.ts`): "Aftermath: 6 merged, 1 stuck". Only the master switch applies (the
   * owner turns the report off on its task); shown whether or not the app is in front.
   */
  readonly boardReport: (text: { readonly title: string; readonly body: string }) => Effect.Effect<void>;
  /** Diagnostics `notify.timers` (summary + target prune fibers) / `notify.targets`. */
  readonly stats: () => { readonly timers: number; readonly targets: number };
}

export class Notifier extends Context.Service<Notifier, NotifierShape>()("aftermath/Notifier") {}

interface Target {
  readonly threadId: string;
  readonly projectId: string;
  readonly cardId: string | null;
}

interface HeldTarget extends Target {
  /** Creation time, for the TTL. */
  readonly at: number;
}

interface Live {
  readonly notificationId: string;
  readonly kind: NotifyKind;
  /** Set for an approval: only resolving that tool call closes it. */
  readonly toolCallId: string | null;
}

/** What an accepted event shows, resolved from the database before the lock is taken. */
interface Prepared {
  readonly kind: NotifyKind;
  readonly toolCallId: string | null;
  readonly target: Target;
  readonly text: NotificationText;
  /**
   * R9-8d: shown beside the thread's live notification, never replacing it (and never replaced):
   * it is not the thread's live one, so only its click target is held (TTL, click, close).
   */
  readonly alongside?: boolean;
}

/** A timer fiber plus a generation: a fiber whose generation is stale does nothing when it wakes. */
interface Timer {
  fiber: Fiber.Fiber<void> | undefined;
  generation: number;
}

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

/** Keeps an input stream's handler alive across a bad event: logs a tag, never the payload. */
const guarded =
  (tag: string) =>
  <E, R>(effect: Effect.Effect<void, E, R>): Effect.Effect<void, never, R> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : log(`notifier: ${tag} failed`),
      ),
    );

export const notifierLayer = (params: NotifierParams) =>
  Layer.effect(
    Notifier,
    Effect.gen(function* () {
      const port = yield* ShellPort;
      const presence = yield* Presence;
      const settings = yield* SettingsService;
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const withDb = Effect.provideContext(db);
      const scope = yield* Effect.scope;

      const shellHub = yield* PubSub.sliding<ShellEvent>(SHELL_EVENTS_CAPACITY);
      yield* Effect.addFinalizer(() => PubSub.shutdown(shellHub));
      const remoteNotifyHub = yield* PubSub.sliding<RemoteNotification>(SHELL_EVENTS_CAPACITY);
      yield* Effect.addFinalizer(() => PubSub.shutdown(remoteNotifyHub));
      let shellListeners = 0;
      /** False: the page still listening is the closed window's, on its way out. */
      let windowOpen = true;
      let heldEvent: { readonly event: ShellEvent; readonly at: number } | null = null;
      const takeHeld = (): ReadonlyArray<ShellEvent> => {
        const held = heldEvent;
        heldEvent = null;
        return held !== null && Date.now() - held.at < SHELL_EVENT_HOLD_MS ? [held.event] : [];
      };
      const publishShellEvent = (event: ShellEvent): Effect.Effect<unknown> =>
        Effect.suspend(() => {
          if (windowOpen && shellListeners > 0) return PubSub.publish(shellHub, event);
          heldEvent = { event, at: Date.now() };
          return Effect.void;
        });
      const shellEvents: Stream.Stream<ShellEvent> = Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(shellHub);
          yield* Effect.acquireRelease(
            Effect.sync(() => void (shellListeners += 1)),
            () => Effect.sync(() => void (shellListeners -= 1)),
          );
          return Stream.concat(Stream.fromIterable(takeHeld()), Stream.fromSubscription(subscription));
        }),
      );
      let remoteSubscribers = 0;
      const hasDelivery = () => port.connected || remoteSubscribers > 0;
      const lock = yield* Semaphore.make(1);
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(lock, effect);

      // ---- State (touched only under `lock`) ----
      let window: { focused: boolean; visible: boolean } = { focused: false, visible: false };
      /** Show times inside the current window, oldest first. */
      const shown: Array<number> = [];
      /** The thread's last accepted turn end, for the cooldown; pruned past the cooldown. */
      const lastEnd = new Map<string, number>();
      /** Thread → its live notification. */
      const live = new Map<string, Live>();
      /** Notification id → click target; insertion order = creation order (LRU and TTL). */
      const targets = new Map<string, HeldTarget>();
      /**
       * Suppressed events awaiting the summary, per kind. Approvals by tool call, so a resolved
       * one leaves the count. Bounded by one window's worth of events: every send or cancel
       * empties it, and the summary fires at most `NOTIFY_WINDOW_MS` after it was armed.
       */
      const pending = { completed: 0, failed: 0, approvals: new Set<string>(), boardMerged: 0, boardNeedsYou: 0 };
      const summary: Timer = { fiber: undefined, generation: 0 };
      const pruner: Timer = { fiber: undefined, generation: 0 };

      const silent = () => !settings.get().notify.sound;
      const post = (message: SERVER_TO_SHELL) => {
        if (port.connected) port.post(message);
      };
      const emitNotify = (
        m: { readonly notificationId: string; readonly title: string; readonly body: string; readonly silent: boolean },
        opts: {
          readonly local?: boolean;
          readonly target?: { readonly projectId: string | null; readonly threadId: string | null; readonly cardId: string | null };
        } = {},
      ) => {
        if (opts.local !== false && port.connected) port.post({ type: "notify", ...m });
        if (remoteSubscribers > 0) {
          PubSub.publishUnsafe(remoteNotifyHub, {
            ...m,
            projectId: opts.target?.projectId ?? null,
            threadId: opts.target?.threadId ?? null,
            cardId: opts.target?.cardId ?? null,
          });
        }
      };
      const focusedVisible = () => window.focused && window.visible;
      /** Turn ends and board notices waiting for the summary ("N more updates"). */
      const pendingUpdates = () => pending.completed + pending.failed + pending.boardMerged + pending.boardNeedsYou;
      const pendingTotal = () => pendingUpdates() + pending.approvals.size;

      /** Stops a timer: its fiber is interrupted outside the lock, and a late wake-up is a no-op. */
      const cancel = (timer: Timer) => {
        timer.generation += 1;
        const fiber = timer.fiber;
        timer.fiber = undefined;
        return fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.forkIn(scope), Effect.asVoid);
      };

      /** Forks `body` (run under the lock) after `delay`, unless the timer is cancelled or re-armed first. */
      const arm = (timer: Timer, delay: number, body: () => Effect.Effect<void>) => {
        timer.generation += 1;
        const generation = timer.generation;
        return Effect.sleep(Duration.millis(Math.max(0, delay))).pipe(
          Effect.andThen(
            locked(
              Effect.suspend(() => {
                if (timer.generation !== generation) return Effect.void;
                // This fiber is ending: a re-arm from inside `body` starts a fresh one.
                timer.fiber = undefined;
                return body();
              }),
            ),
          ),
          guarded("timer"),
          Effect.forkIn(scope),
          Effect.tap((fiber) =>
            Effect.sync(() => {
              timer.fiber = fiber;
              fiber.addObserver(() => {
                if (timer.fiber === fiber) timer.fiber = undefined;
              });
            }),
          ),
          Effect.asVoid,
        );
      };

      const forgetTarget = (notificationId: string) => {
        const target = targets.get(notificationId);
        if (target === undefined) return;
        targets.delete(notificationId);
        if (live.get(target.threadId)?.notificationId === notificationId) live.delete(target.threadId);
      };

      /** Releases targets past the TTL; the prune timer runs only while a target is held. */
      const pruneTargets = (): Effect.Effect<void> => {
        const now = Date.now();
        for (const [id, target] of targets) {
          if (target.at > now - NOTIFY_TARGET_TTL_MS) break; // creation order: the rest are younger
          forgetTarget(id);
        }
        return syncPruner();
      };

      /** Keeps the prune timer armed for the oldest target, or stops it when none is held. */
      function syncPruner(): Effect.Effect<void> {
        const oldest = targets.values().next();
        if (oldest.done === true) return cancel(pruner);
        if (pruner.fiber !== undefined) return Effect.void;
        return arm(pruner, oldest.value.at + NOTIFY_TARGET_TTL_MS - Date.now(), pruneTargets);
      }

      const remember = (
        notificationId: string,
        target: Target,
        kind: NotifyKind,
        toolCallId: string | null,
        alongside = false,
      ) => {
        targets.set(notificationId, { ...target, at: Date.now() });
        if (!alongside) live.set(target.threadId, { notificationId, kind, toolCallId });
        while (targets.size > NOTIFY_TARGETS_MAX) {
          const oldest = targets.keys().next();
          if (oldest.done === true) break;
          forgetTarget(oldest.value);
        }
      };

      /** Closes the thread's live notification, when `match` (default: any) accepts it. */
      const closeThread = (threadId: string, match: (current: Live) => boolean = () => true) => {
        const current = live.get(threadId);
        if (current === undefined || !match(current)) return;
        post({ type: "notify-close", notificationId: current.notificationId });
        forgetTarget(current.notificationId);
      };

      /** In a focused, visible window, a thread the owner is looking at has no business notifying. */
      const closeVisible = () => {
        if (!focusedVisible()) return;
        for (const threadId of [...live.keys()]) {
          if (presence.isVisible(threadId)) closeThread(threadId);
        }
      };

      const prune = (now: number) => {
        while (shown.length > 0 && (shown[0] ?? now) <= now - NOTIFY_WINDOW_MS) shown.shift();
        for (const [threadId, at] of lastEnd) {
          if (at <= now - NOTIFY_THREAD_COOLDOWN_MS) lastEnd.delete(threadId);
        }
      };

      /** Drops the pending summary and its timer. */
      const clearSummary = () => {
        pending.completed = 0;
        pending.failed = 0;
        pending.approvals.clear();
        pending.boardMerged = 0;
        pending.boardNeedsYou = 0;
        return cancel(summary);
      };

      /** Takes out the counts the current switches no longer allow; cancels when nothing is left. */
      const applySwitches = (notify: AppSettings["notify"]) => {
        if (!notify.enabled) return clearSummary();
        if (!notify.turnCompleted) pending.completed = 0;
        if (!notify.turnFailed) pending.failed = 0;
        if (!notify.approval) pending.approvals.clear();
        if (!boardNoticeEnabled(notify, "merged")) pending.boardMerged = 0;
        if (!boardNoticeEnabled(notify, "needs-you")) pending.boardNeedsYou = 0;
        return pendingTotal() === 0 ? clearSummary() : Effect.void;
      };

      const showSummary = (): Effect.Effect<void> => {
        const now = Date.now();
        prune(now);
        const notify = settings.get().notify;
        // A summary counts only what the switches allow at send time, and never into a window
        // the owner is looking at.
        if (remoteSubscribers === 0 && focusedVisible()) return clearSummary();
        const applied = applySwitches(notify);
        if (pendingTotal() === 0) return applied;
        if (shown.length >= NOTIFY_MAX_PER_WINDOW) return armSummary(now);
        const text = summaryText(pendingUpdates(), pending.approvals.size);
        emitNotify({ notificationId: crypto.randomUUID(), ...text, silent: silent() }, { local: !focusedVisible() });
        shown.push(now);
        return clearSummary();
      };

      /** Arms the one summary timer for when the oldest shown notification leaves the window. */
      function armSummary(now: number): Effect.Effect<void> {
        if (summary.fiber !== undefined) return Effect.void;
        const oldest = shown[0] ?? now;
        return arm(summary, oldest + NOTIFY_WINDOW_MS - now, showSummary);
      }

      const wantsNotification = (threadId: string) => {
        const background = !focusedVisible();
        return settings.get().notify.when === "background" ? background : background || !presence.isVisible(threadId);
      };

      const kindEnabled = (kind: NotifyKind) => {
        const notify = settings.get().notify;
        if (!notify.enabled) return false;
        if (kind === "approval") return notify.approval;
        if (kind === "turn-completed") return notify.turnCompleted;
        return notify.turnFailed;
      };

      const isApproval = (current: Live) => current.kind === "approval";

      /** Resolves names and the click target; none for a thread that no longer exists. */
      const prepare = (
        threadId: string,
        kind: NotifyKind,
        textKind: NotificationTextKind,
        toolCallId: string | null,
        /** A finished turn: its notification quotes the turn's last reply when it wrote one. */
        turnId?: string,
      ) =>
        Effect.gen(function* () {
          const thread = yield* Threads.get(threadId);
          if (Option.isNone(thread)) return Option.none<Prepared>();
          const card = yield* Cards.byThread(threadId);
          const project = yield* Projects.get(thread.value.projectId);
          const cardRow = Option.getOrUndefined(card);
          const kindText = textKind === "moved-to-review" && cardRow === undefined ? "turn-finished" : textKind;
          const names = {
            title: cardRow?.title ?? thread.value.title,
            projectName: Option.getOrUndefined(project)?.name,
            accountName: params.accountName(thread.value.accountId),
          };
          const reply = kindText === "turn-finished" && turnId !== undefined ? yield* Events.lastReplyOfTurn(threadId, turnId) : null;
          const text = reply === null ? notificationText(kindText, names) : replyText(names, reply);
          return Option.some<Prepared>({
            kind,
            toolCallId,
            target: { threadId, projectId: thread.value.projectId, cardId: cardRow?.id ?? null },
            text,
          });
        }).pipe(withDb);

      const accept = (prepared: Prepared) =>
        locked(
          Effect.suspend(() => {
            const { kind, toolCallId, target, text } = prepared;
            const alongside = prepared.alongside === true;
            if (!kindEnabled(kind)) return Effect.void;
            const localWants = wantsNotification(target.threadId);
            if (!localWants && remoteSubscribers === 0) return Effect.void;
            const now = Date.now();
            prune(now);
            if (kind !== "approval" && !alongside) {
              if (lastEnd.has(target.threadId)) {
                // Dropped by the cooldown, but the turn is over: its approval prompt goes.
                closeThread(target.threadId, isApproval);
                return syncPruner();
              }
              lastEnd.set(target.threadId, now);
            }
            if (!alongside) closeThread(target.threadId);
            if (shown.length >= NOTIFY_MAX_PER_WINDOW) {
              if (kind === "approval" && toolCallId !== null) pending.approvals.add(toolCallId);
              else if (kind === "turn-completed") pending.completed += 1;
              else if (kind === "turn-failed") pending.failed += 1;
              return Effect.andThen(armSummary(now), syncPruner());
            }
            const notificationId = crypto.randomUUID();
            emitNotify({ notificationId, ...text, silent: silent() }, { local: localWants, target });
            shown.push(now);
            remember(notificationId, target, kind, toolCallId, alongside);
            return syncPruner();
          }),
        );

      const textKindOf = (input: Extract<NotifyInput, { type: "turn-ended" }>): NotificationTextKind =>
        input.outcome === "completed"
          ? input.origin === "board"
            ? "moved-to-review"
            : "turn-finished"
          : input.reason === "account-login-required"
            ? "login-required"
            : "turn-failed";

      const onInput = (input: NotifyInput): Effect.Effect<void> => {
        if (input.type === "approval-resolved") {
          return locked(
            Effect.suspend(() => {
              closeThread(input.threadId, (current) => current.toolCallId === input.toolCallId);
              // A resolved approval never reaches a summary.
              const emptied = pending.approvals.delete(input.toolCallId) && pendingTotal() === 0;
              return Effect.andThen(emptied ? clearSummary() : Effect.void, syncPruner());
            }),
          );
        }
        // R9-8d: a nested repository the turn made (or could not check) is approval-worthy: under
        // the approval switch, no cooldown, shown beside the turn's own notification, which then
        // follows as usual (review N3: a failed or login-required text is never replaced, and
        // with approvals off only the turn's own notification is shown).
        const nestedRepo =
          input.type === "turn-ended" && input.nestedRepo !== undefined && kindEnabled("approval")
            ? prepare(
                input.threadId,
                "approval",
                input.nestedRepo === "added" ? "nested-repo" : "nested-check-failed",
                `nested-repo:${input.threadId}:${input.at}`,
              ).pipe(
                Effect.flatMap(
                  Option.match({ onNone: () => Effect.void, onSome: (p) => accept({ ...p, alongside: true }) }),
                ),
              )
            : Effect.void;
        return nestedRepo.pipe(Effect.andThen(Effect.suspend(() => onTurnOrApproval(input))));
      };

      const onTurnOrApproval = (input: Exclude<NotifyInput, { type: "approval-resolved" }>): Effect.Effect<void> => {
        const kind: NotifyKind =
          input.type === "approval-requested"
            ? "approval"
            : input.outcome === "completed"
              ? "turn-completed"
              : "turn-failed";
        // Interrupted turns never notify; a disabled kind is dropped before any lookup or count.
        if (input.type === "turn-ended" && input.outcome === "interrupted") return Effect.void;
        if (!kindEnabled(kind)) return Effect.void;
        const textKind: NotificationTextKind =
          input.type === "approval-requested" ? (input.asks ?? "approval") : textKindOf(input);
        const toolCallId = input.type === "approval-requested" ? input.toolCallId : null;
        const turnId = input.type === "turn-ended" ? input.turnId : undefined;
        return prepare(input.threadId, kind, textKind, toolCallId, turnId).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: accept })),
        );
      };

      const onShellMessage = (message: SHELL_TO_SERVER): Effect.Effect<void> =>
        locked(
          Effect.suspend(() => {
            switch (message.type) {
              case "window-state": {
                window = { focused: message.focused, visible: message.visible };
                closeVisible();
                return Effect.andThen(focusedVisible() ? clearSummary() : Effect.void, syncPruner());
              }
              case "notification-closed": {
                forgetTarget(message.notificationId);
                return syncPruner();
              }
              case "notification-click": {
                const target = targets.get(message.notificationId);
                // An unknown id (expired, evicted, or from before a server respawn) is ignored.
                if (target === undefined) return Effect.void;
                forgetTarget(message.notificationId);
                const event: ShellEvent = {
                  type: "focus-thread",
                  projectId: target.projectId,
                  threadId: target.threadId,
                  cardId: target.cardId,
                };
                return publishShellEvent(event).pipe(Effect.andThen(syncPruner()));
              }
              case "open":
                return publishShellEvent(message.target).pipe(Effect.asVoid);
              // Sleep and wake are the board's (`KanbanEngine.onPower`).
              case "power":
              // The browser pane's answers are the browser tools' (`browser/shell-browser.ts`).
              case "browser-result":
              // Its tabs' routes to another machine are the thread moves' (`http.ts`).
              case "browser-route-ask":
              case "browser-used":
              // The artifacts' own printer's (`artifacts/printer.ts`).
              case "print-result":
              case "draw-result":
              // The Keychain's answer to an MCP secrets save is the secret store's (`mcp-servers/secrets.ts`).
              case "mcp-secrets-kept":
              // The release updater's (`http.ts`).
              case "check-release":
                return Effect.void;
              // The terminals read it too (`http.ts`).
              case "window-open":
                windowOpen = message.open;
                // Clicked while the new page was already listening but its window not yet announced.
                return windowOpen && shellListeners > 0 ? Effect.asVoid(PubSub.publishAll(shellHub, takeHeld())) : Effect.void;
            }
          }),
        );

      const onPresenceChange = locked(Effect.suspend(() => (closeVisible(), syncPruner())));
      const onSettings = (next: AppSettings) => locked(Effect.suspend(() => applySwitches(next.notify)));

      yield* Stream.runForEach(params.events, (input) =>
        hasDelivery() ? onInput(input).pipe(guarded("event")) : Effect.void,
      ).pipe(Effect.forkIn(scope));
      yield* Stream.runForEach(settings.changes, (next) =>
        hasDelivery() ? onSettings(next).pipe(guarded("settings")) : Effect.void,
      ).pipe(Effect.forkIn(scope));
      if (port.connected) {
        yield* Stream.runForEach(port.messages, (message) => onShellMessage(message).pipe(guarded("shell"))).pipe(
          Effect.forkIn(scope),
        );
        yield* Stream.runForEach(presence.changes, () => onPresenceChange.pipe(guarded("presence"))).pipe(
          Effect.forkIn(scope),
        );
      }
      // Releases every held entry on shutdown (the timer fibers are interrupted with the scope).
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          targets.clear();
          live.clear();
          lastEnd.clear();
          pending.approvals.clear();
          shown.length = 0;
        }),
      );

      const sendTest = Effect.sync(() => {
        if (!hasDelivery() || !settings.get().notify.enabled) return;
        emitNotify({ notificationId: crypto.randomUUID(), ...testText(), silent: silent() });
      });

      const remoteConnected = (deviceName: string, accountName: string, byAccount = false) =>
        Effect.sync(() => {
          if (!port.connected || !settings.get().notify.enabled) return;
          post({ type: "notify", notificationId: crypto.randomUUID(), ...remoteConnectedText(deviceName, accountName, byAccount), silent: silent() });
        });

      const remoteThread: NotifierShape["remoteThread"] = (a) =>
        Effect.sync(() => {
          if (!port.connected || !kindEnabled(a.kind === "approval" ? "approval" : "turn-completed")) return;
          if (settings.get().notify.when === "background" && focusedVisible()) return;
          post({ type: "notify", notificationId: crypto.randomUUID(), ...remoteThreadText(a.kind, a), silent: silent() });
        });

      const boardNotice: NotifierShape["boardNotice"] = (notice) =>
        Effect.gen(function* () {
          if (!hasDelivery() || !boardNoticeEnabled(settings.get().notify, notice.kind)) return;
          // Names are read before the lock, like a thread event's.
          const project = yield* Projects.get(notice.projectId).pipe(withDb, Effect.orElseSucceed(() => Option.none()));
          const text = boardNoticeText(notice.kind, {
            title: notice.title ?? undefined,
            reason: notice.reason ?? undefined,
            projectName: Option.getOrUndefined(project)?.name,
          });
          yield* locked(
            Effect.suspend(() => {
              if (!boardNoticeEnabled(settings.get().notify, notice.kind)) return Effect.void;
              const localWants =
                !(settings.get().notify.when === "background" && focusedVisible()) &&
                !(notice.kind === "queue-paused" && focusedVisible());
              if (!localWants && remoteSubscribers === 0) return Effect.void;
              // The sliding window, as for a turn's notification (follow-ups A): a burst (an
              // account logged out, eight cards failed in one pass) folds into the summary.
              const now = Date.now();
              prune(now);
              if (shown.length >= NOTIFY_MAX_PER_WINDOW) {
                if (notice.kind === "merged") pending.boardMerged += 1;
                else pending.boardNeedsYou += 1;
                return Effect.andThen(armSummary(now), syncPruner());
              }
              const notificationId = crypto.randomUUID();
              emitNotify(
                { notificationId, ...text, silent: silent() },
                { local: localWants, target: { projectId: notice.projectId, threadId: notice.threadId, cardId: notice.cardId } },
              );
              shown.push(now);
              if (notice.threadId !== null && port.connected) {
                const target = { threadId: notice.threadId, projectId: notice.projectId, cardId: notice.cardId };
                remember(notificationId, target, "turn-failed", null, true);
              }
              return syncPruner();
            }),
          );
        }).pipe(guarded("board"));

      const boardReport: NotifierShape["boardReport"] = (text) =>
        Effect.sync(() => {
          if (!hasDelivery() || !settings.get().notify.enabled) return;
          emitNotify({ notificationId: crypto.randomUUID(), title: text.title, body: text.body, silent: silent() });
        });

      const remoteNotifications: Stream.Stream<RemoteNotification> = Stream.unwrap(
        Effect.acquireRelease(
          Effect.sync(() => {
            remoteSubscribers += 1;
            return Stream.fromPubSub(remoteNotifyHub);
          }),
          () =>
            Effect.sync(() => {
              remoteSubscribers = Math.max(0, remoteSubscribers - 1);
            }),
        ),
      );

      return {
        shellEvents,
        remoteNotifications,
        boardNotice,
        boardReport,
        sendTest,
        remoteConnected,
        remoteThread,
        stats: () => ({
          timers: (summary.fiber === undefined ? 0 : 1) + (pruner.fiber === undefined ? 0 : 1),
          targets: targets.size,
        }),
      };
    }),
  );
