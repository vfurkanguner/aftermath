import type { NotifyKind, SERVER_TO_SHELL, SHELL_TO_SERVER, ShellEvent, TurnFailureReason } from "@aftermath/contracts";
import { Cause, Context, Duration, Effect, type Fiber, Layer, Option, PubSub, Scope, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { SettingsService } from "../settings/settings-service.js";
import { type NotificationText, type NotificationTextKind, notificationText, summaryText, testText } from "./copy.js";
import { Presence } from "./presence.js";
import { ShellPort } from "./shell-port.js";

/*
 * The notifier (spec §10.6 rulings 2-5). It hears thread events (an injected `NotifyInput`
 * stream), the main's window state and clicks (`ShellPort`) and panel presence, and posts
 * `notify` / `notify-close` to the main. Rules, in order, per event:
 *   1. the kind's settings switch (and the master switch): a disabled kind is dropped before it
 *      can count toward anything;
 *   2. visibility (`when`);
 *   3. one live notification per thread: completed/failed events within the thread cooldown are
 *      dropped (an approval never is); an accepted event closes the thread's live one first;
 *   4. the sliding window: past `NOTIFY_MAX_PER_WINDOW` shown in `NOTIFY_WINDOW_MS`, the event is
 *      counted into a pending summary, shown when the oldest leaves the window (counts only, no
 *      target);
 *   5. post with a fresh id and remember its click target (LRU).
 * All state changes run under one lock, so the three input streams and the summary timer never
 * interleave. Held memory: at most one timer fiber (only while a summary is pending), at most
 * `NOTIFY_TARGETS_MAX` targets (released on close, click, replacement or eviction), and the window
 * and cooldown entries, pruned on every event to the last window. The standalone server
 * (`ShellPort.connected === false`) subscribes to nothing and never notifies.
 * Logs carry reason tags and counts only.
 */

export const NOTIFY_WINDOW_MS = 10_000;
export const NOTIFY_MAX_PER_WINDOW = 4;
/** Completed and failed only; an approval always replaces. */
export const NOTIFY_THREAD_COOLDOWN_MS = 3_000;
/** Click targets kept (LRU). */
export const NOTIFY_TARGETS_MAX = 64;

/** Clicks waiting for a slow `WatchShellEvents` reader; older ones slide out. */
const SHELL_EVENTS_CAPACITY = 16;

/**
 * The notifier's input (pre-flight A19). Task 5 feeds it from the chat service's activity:
 * `at` is the epoch-ms time the terminal event was persisted (the latency clock), `reason` the
 * turn's failure reason, `origin` who started the turn (a card's board run moves it to Review).
 */
export type NotifyInput =
  | {
      readonly type: "approval-requested";
      readonly threadId: string;
      readonly toolCallId: string;
      readonly at: number;
    }
  | { readonly type: "approval-resolved"; readonly threadId: string; readonly toolCallId: string }
  | {
      readonly type: "turn-ended";
      readonly threadId: string;
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly reason?: TurnFailureReason;
      readonly origin?: "owner" | "board";
      readonly at: number;
    };

export interface NotifierParams {
  readonly events: Stream.Stream<NotifyInput>;
  /** The account's display name (from the account service, in memory). */
  readonly accountName: (accountId: string) => string | undefined;
}

export interface NotifierShape {
  /** Notification clicks to act on (`WatchShellEvents`); emits only on a click. */
  readonly shellEvents: Stream.Stream<ShellEvent>;
  /** `SendTestNotification`: fixed text, bypasses visibility and the window, not the master switch. */
  readonly sendTest: Effect.Effect<void>;
  /** Diagnostics `notify.timers` / `notify.targets`. */
  readonly stats: () => { readonly timers: number; readonly targets: number };
}

export class Notifier extends Context.Service<Notifier, NotifierShape>()("aftermath/Notifier") {}

interface Target {
  readonly threadId: string;
  readonly projectId: string;
  readonly cardId: string | null;
}

interface Live {
  readonly notificationId: string;
  readonly kind: NotifyKind;
}

/** What an accepted event shows, resolved from the database before the lock is taken. */
interface Prepared {
  readonly kind: NotifyKind;
  readonly target: Target;
  readonly text: NotificationText;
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
      const lock = yield* Semaphore.make(1);
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(lock, effect);

      // ---- State (touched only under `lock`) ----
      let window: { focused: boolean; visible: boolean } = { focused: false, visible: false };
      /** Show times inside the current window, oldest first. */
      const shown: Array<number> = [];
      /** The thread's last accepted event time, for the cooldown; pruned past the cooldown. */
      const lastAt = new Map<string, number>();
      /** Thread → its live notification. */
      const live = new Map<string, Live>();
      /** Notification id → click target, insertion order = recency (LRU). */
      const targets = new Map<string, Target>();
      const pending = { updates: 0, approvals: 0 };
      let summaryFiber: Fiber.Fiber<void> | undefined;

      const silent = () => !settings.get().notify.sound;
      const post = (message: SERVER_TO_SHELL) => port.post(message);

      const forgetTarget = (notificationId: string) => {
        const target = targets.get(notificationId);
        if (target === undefined) return;
        targets.delete(notificationId);
        if (live.get(target.threadId)?.notificationId === notificationId) live.delete(target.threadId);
      };

      const remember = (notificationId: string, target: Target, kind: NotifyKind) => {
        targets.set(notificationId, target);
        live.set(target.threadId, { notificationId, kind });
        while (targets.size > NOTIFY_TARGETS_MAX) {
          const oldest = targets.keys().next();
          if (oldest.done === true) break;
          forgetTarget(oldest.value);
        }
      };

      /** Closes the thread's live notification (of `onlyKind`, when given). */
      const closeThread = (threadId: string, onlyKind?: NotifyKind) => {
        const current = live.get(threadId);
        if (current === undefined) return;
        if (onlyKind !== undefined && current.kind !== onlyKind) return;
        post({ type: "notify-close", notificationId: current.notificationId });
        forgetTarget(current.notificationId);
      };

      /** In a focused, visible window, a thread the owner is looking at has no business notifying. */
      const closeVisible = () => {
        if (!(window.focused && window.visible)) return;
        for (const threadId of [...live.keys()]) {
          if (presence.isVisible(threadId)) closeThread(threadId);
        }
      };

      const prune = (now: number) => {
        while (shown.length > 0 && (shown[0] ?? now) <= now - NOTIFY_WINDOW_MS) shown.shift();
        for (const [threadId, at] of lastAt) {
          if (at <= now - NOTIFY_THREAD_COOLDOWN_MS) lastAt.delete(threadId);
        }
      };

      const showSummary = Effect.suspend(() => {
        const now = Date.now();
        prune(now);
        if (pending.updates + pending.approvals === 0) return Effect.void;
        if (shown.length >= NOTIFY_MAX_PER_WINDOW) return armSummary(now);
        const text = summaryText(pending.updates, pending.approvals);
        pending.updates = 0;
        pending.approvals = 0;
        if (!settings.get().notify.enabled) return Effect.void;
        post({ type: "notify", notificationId: crypto.randomUUID(), ...text, silent: silent() });
        shown.push(now);
        return Effect.void;
      });

      /** Arms the one summary timer for when the oldest shown notification leaves the window. */
      function armSummary(now: number): Effect.Effect<void> {
        if (summaryFiber !== undefined) return Effect.void;
        const oldest = shown[0] ?? now;
        const delay = Math.max(0, oldest + NOTIFY_WINDOW_MS - now);
        return Effect.sleep(Duration.millis(delay)).pipe(
          Effect.andThen(
            locked(
              Effect.suspend(() => {
                // This fiber is ending: a re-arm from inside `showSummary` must start a fresh one.
                summaryFiber = undefined;
                return showSummary;
              }),
            ),
          ),
          guarded("summary"),
          Effect.forkIn(scope),
          Effect.tap((fiber) =>
            Effect.sync(() => {
              summaryFiber = fiber;
              fiber.addObserver(() => {
                if (summaryFiber === fiber) summaryFiber = undefined;
              });
            }),
          ),
          Effect.asVoid,
        );
      }

      const wantsNotification = (threadId: string) => {
        const background = !(window.focused && window.visible);
        return settings.get().notify.when === "background" ? background : background || !presence.isVisible(threadId);
      };

      const kindEnabled = (kind: NotifyKind) => {
        const notify = settings.get().notify;
        if (!notify.enabled) return false;
        if (kind === "approval") return notify.approval;
        if (kind === "turn-completed") return notify.turnCompleted;
        return notify.turnFailed;
      };

      /** Resolves names and the click target; none for a thread that no longer exists. */
      const prepare = (threadId: string, kind: NotifyKind, textKind: NotificationTextKind) =>
        Effect.gen(function* () {
          const thread = yield* Threads.get(threadId);
          if (Option.isNone(thread)) return Option.none<Prepared>();
          const card = yield* Cards.byThread(threadId);
          const project = yield* Projects.get(thread.value.projectId);
          const cardRow = Option.getOrUndefined(card);
          const kindText = textKind === "moved-to-review" && cardRow === undefined ? "turn-finished" : textKind;
          const text = notificationText(kindText, {
            title: cardRow?.title ?? thread.value.title,
            projectName: Option.getOrUndefined(project)?.name,
            accountName: params.accountName(thread.value.accountId),
          });
          return Option.some<Prepared>({
            kind,
            target: { threadId, projectId: thread.value.projectId, cardId: cardRow?.id ?? null },
            text,
          });
        }).pipe(withDb);

      const accept = (prepared: Prepared) =>
        locked(
          Effect.suspend(() => {
            const { kind, target, text } = prepared;
            if (!kindEnabled(kind)) return Effect.void;
            if (!wantsNotification(target.threadId)) return Effect.void;
            const now = Date.now();
            prune(now);
            if (kind !== "approval" && lastAt.has(target.threadId)) return Effect.void;
            closeThread(target.threadId);
            lastAt.set(target.threadId, now);
            if (shown.length >= NOTIFY_MAX_PER_WINDOW) {
              if (kind === "approval") pending.approvals += 1;
              else pending.updates += 1;
              return armSummary(now);
            }
            const notificationId = crypto.randomUUID();
            post({ type: "notify", notificationId, ...text, silent: silent() });
            shown.push(now);
            remember(notificationId, target, kind);
            return Effect.void;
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
          return locked(Effect.sync(() => closeThread(input.threadId, "approval")));
        }
        const kind: NotifyKind =
          input.type === "approval-requested"
            ? "approval"
            : input.outcome === "completed"
              ? "turn-completed"
              : "turn-failed";
        // Interrupted turns never notify; a disabled kind is dropped before any lookup or count.
        if (input.type === "turn-ended" && input.outcome === "interrupted") return Effect.void;
        if (!kindEnabled(kind)) return Effect.void;
        const textKind = input.type === "approval-requested" ? "approval" : textKindOf(input);
        return prepare(input.threadId, kind, textKind).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: accept })),
        );
      };

      const onShellMessage = (message: SHELL_TO_SERVER): Effect.Effect<void> =>
        locked(
          Effect.suspend(() => {
            if (message.type === "window-state") {
              window = { focused: message.focused, visible: message.visible };
              closeVisible();
              return Effect.void;
            }
            const target = targets.get(message.notificationId);
            // An unknown id (evicted, or from before a server respawn) is ignored.
            if (target === undefined) return Effect.void;
            forgetTarget(message.notificationId);
            const event: ShellEvent = { type: "focus-thread", ...target };
            return PubSub.publish(shellHub, event).pipe(Effect.asVoid);
          }),
        );

      const onPresenceChange = locked(Effect.sync(closeVisible));

      if (port.connected) {
        yield* Stream.runForEach(params.events, (input) => onInput(input).pipe(guarded("event"))).pipe(
          Effect.forkIn(scope),
        );
        yield* Stream.runForEach(port.messages, (message) => onShellMessage(message).pipe(guarded("shell"))).pipe(
          Effect.forkIn(scope),
        );
        yield* Stream.runForEach(presence.changes, () => onPresenceChange.pipe(guarded("presence"))).pipe(
          Effect.forkIn(scope),
        );
      }
      // Releases every held entry on shutdown (the timer fiber is interrupted with the scope).
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          targets.clear();
          live.clear();
          lastAt.clear();
          shown.length = 0;
        }),
      );

      const sendTest = Effect.sync(() => {
        if (!port.connected || !settings.get().notify.enabled) return;
        post({ type: "notify", notificationId: crypto.randomUUID(), ...testText(), silent: silent() });
      });

      return {
        shellEvents: Stream.fromPubSub(shellHub),
        sendTest,
        stats: () => ({ timers: summaryFiber === undefined ? 0 : 1, targets: targets.size }),
      };
    }),
  );
