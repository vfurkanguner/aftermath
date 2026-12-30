import type { Glance, LivePrefs } from "@aftermath/contracts";
import { Cause, Duration, Effect, Schedule, Semaphore } from "effect";
import type { LiveTarget } from "../db/push-live.js";
import type { LiveMessage } from "./apns.js";
import type { DeliveryOutcome } from "./push-service.js";
import { doneLine, FAILED_LINE, type GlanceInfo, glanceOf, type GlanceRow, makeGlanceRows } from "./glance.js";
import type { PushActivity, ThreadInfo } from "./push-notifier.js";

/*
 * The phones' Live Activity: one for this computer, showing its threads. It is started once
 * something needs the owner or has worked for a while, changed as things change (at once when a
 * thread's state does, at a slower beat for how far along it is), and ended when nothing runs.
 */

/** A turn shorter than this starts no Live Activity. */
export const LIVE_AFTER_MS = 20_000;
/** How far along a turn is, is looked up and sent this often. */
export const LIVE_BEAT_MS = 15_000;
/** With no news for this long it is sent again, so the phone knows the computer still answers. */
export const LIVE_AGAIN_MS = 8 * 60_000;
/** Past this the phone says when it last heard. */
export const LIVE_STALE_MS = 10 * 60_000;
/** What ended stays on the lock screen this long. */
export const LIVE_LEFT_MS = 30 * 60_000;

export interface LivePhonesDeps {
  readonly host: Effect.Effect<{ readonly hostId: string; readonly hostName: string } | undefined>;
  readonly targets: Effect.Effect<ReadonlyArray<LiveTarget>>;
  readonly send: (target: LiveTarget, token: string, message: LiveMessage) => Effect.Effect<DeliveryOutcome>;
  readonly threadInfo: (threadId: string) => Effect.Effect<ThreadInfo | undefined>;
  readonly granted: (accountId: string, isOwner: boolean, projectId: string) => Effect.Effect<boolean>;
  readonly isWatching: (deviceId: string, threadId: string) => boolean;
  readonly step: (threadId: string, turnId: string) => Effect.Effect<GlanceRow["step"]>;
  readonly filesChanged: (threadId: string, turnId: string) => Effect.Effect<number>;
  readonly ownerPhones: () => boolean;
  readonly now?: () => number;
}

type Phone = Pick<LiveTarget, "accountId" | "isOwner">;

const log = (line: string) => Effect.sync(() => console.error(`[push] ${line}`));

export const makeLivePhones = (deps: LivePhonesDeps) => {
  const now = deps.now ?? Date.now;
  const rows = makeGlanceRows();
  /** Per device: what it was sent last, and that this spell of work already has (or had) its activity. */
  const sent = new Map<string, { readonly what: string; readonly states: string; readonly at: number }>();
  const had = new Set<string>();

  const sees = (phone: Phone, info: ThreadInfo) =>
    phone.isOwner
      ? Effect.succeed(true)
      : info.isPrivate === true && phone.accountId !== info.startedBy
        ? Effect.succeed(false)
        : deps.granted(phone.accountId, false, info.projectId);

  /** What this phone may see of what runs; `prefs`: and wants to. */
  const glanceFor = (phone: Phone, prefs?: LivePrefs): Effect.Effect<Glance | null> =>
    Effect.gen(function* () {
      const host = yield* deps.host;
      if (host === undefined) return null;
      const seen: Array<readonly [GlanceRow, GlanceInfo]> = [];
      let part = false;
      for (const row of rows.all()) {
        const info = yield* deps.threadInfo(row.threadId);
        if (info === undefined || !(yield* sees(phone, info))) continue;
        if (prefs !== undefined && !(info.cardId === undefined ? prefs.threads : prefs.cards)) {
          part = true;
          continue;
        }
        seen.push([row, info]);
      }
      return { ...glanceOf(host, seen, now()), ...(part ? { part } : {}) };
    });

  const tell = (target: LiveTarget) =>
    Effect.gen(function* () {
      const glance = yield* glanceFor(target, target.prefs);
      if (glance === null) return;
      const on = target.prefs.on && (!target.isOwner || deps.ownerPhones());
      const live = on && glance.working + glance.needs > 0;
      const message = (event: LiveMessage["event"], urgent: boolean): LiveMessage => ({ event, glance, urgent, staleAt: glance.at + LIVE_STALE_MS, leaveAt: event === "end" ? glance.at + (on && glance.threads.length > 0 ? LIVE_LEFT_MS : 0) : undefined });
      if (!live) had.delete(target.deviceId);
      if (target.token !== null) {
        if (!live) {
          sent.delete(target.deviceId);
          yield* deps.send(target, target.token, message("end", true));
          return;
        }
        had.add(target.deviceId);
        const what = JSON.stringify([glance.threads, glance.working, glance.needs]);
        const states = JSON.stringify(glance.threads.map((t) => [t.id, t.state, t.ask?.requestId]));
        const last = sent.get(target.deviceId);
        if (last?.what === what && glance.at - last.at < LIVE_AGAIN_MS) return;
        sent.set(target.deviceId, { what, states, at: glance.at });
        // Not delivered: the next beat tries again.
        if ((yield* deps.send(target, target.token, message("update", last?.states !== states))) === "failed") sent.delete(target.deviceId);
        return;
      }
      if (!live || target.startToken === null || had.has(target.deviceId)) return;
      const worth = glance.needs > 0 || glance.threads.some((t) => t.state === "working" && glance.at - t.since >= LIVE_AFTER_MS);
      // Someone reading it in the app needs no card about it.
      if (!worth || glance.threads.some((t) => deps.isWatching(target.deviceId, t.id))) return;
      had.add(target.deviceId);
      // Not delivered: the next beat tries again.
      if ((yield* deps.send(target, target.startToken, message("start", true))) === "failed") had.delete(target.deviceId);
    });

  const tellAll = Effect.gen(function* () {
    for (const target of yield* deps.targets) yield* tell(target);
  });

  /** Takes in what happened; `tellAll` follows. */
  const hear = (a: PushActivity): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const e = a as Extract<PushActivity, { threadId: string }> & { readonly turnId: string };
      if (a.type === "turn-started") rows.started(e.threadId, e.turnId, now());
      else if (a.type === "approval-requested") {
        const ask = a as Extract<PushActivity, { type: "approval-requested" }>;
        rows.asked(ask.threadId, { requestId: ask.requestId, toolName: ask.toolName, input: ask.input, at: ask.at });
      } else if (a.type === "approval-resolved") rows.answered(e.threadId, (a as Extract<PushActivity, { type: "approval-resolved" }>).requestId);
      else if (a.type === "turn-ended") {
        const end = a as Extract<PushActivity, { type: "turn-ended" }>;
        const row = rows.get(end.threadId);
        const done = end.outcome === "completed" && row !== undefined;
        const files = done ? yield* deps.filesChanged(end.threadId, end.turnId) : 0;
        const line =
          done ? doneLine(end.at - row.startedAt, files) : end.outcome === "failed" || end.interruptReason?.startsWith("watchdog") === true ? FAILED_LINE : null;
        rows.ended(end.threadId, end.turnId, end.at, end.outcome !== "completed", line, files);
      } else return false;
      return true;
    });

  const refreshSteps = Effect.gen(function* () {
    for (const row of rows.all()) if (row.ended === null) rows.stepped(row.threadId, row.turnId, yield* deps.step(row.threadId, row.turnId));
  });

  const beat = Effect.gen(function* () {
    // Nobody to tell: how far along it is, is looked up when a phone asks.
    if ((yield* deps.targets).length === 0) return;
    yield* refreshSteps;
    yield* tellAll;
  });

  return { hear, tellAll, beat, refreshSteps, glanceFor, row: rows.get };
};

export type LivePhones = ReturnType<typeof runLivePhones> extends Effect.Effect<infer A, infer _E, infer _R> ? A : never;

/** Runs it until the scope closes; one thing at a time, and nothing here ever fails its caller. */
export const runLivePhones = (deps: LivePhonesDeps, beatMs: number = LIVE_BEAT_MS) =>
  Effect.gen(function* () {
    const live = makeLivePhones(deps);
    const lock = yield* Semaphore.make(1);
    const scope = yield* Effect.scope;
    const quiet = (effect: Effect.Effect<unknown>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : log("the Live Activity could not be told"))),
      );
    const telling = Semaphore.withPermit(lock, quiet(live.tellAll)).pipe(Effect.forkIn(scope), Effect.asVoid);
    yield* Semaphore.withPermit(lock, quiet(live.beat)).pipe(Effect.schedule(Schedule.spaced(Duration.millis(beatMs))), Effect.forkIn(scope));
    return {
      /** The rows are up to date when this returns; the phones are told after it. */
      hear: (a: PushActivity) => live.hear(a).pipe(Effect.catchCause(() => Effect.succeed(false)), Effect.flatMap((changed) => (changed ? telling : Effect.void))),
      changed: telling,
      /** `fresh`: with how far along each thread is, looked up now. */
      glanceFor: (phone: Phone, fresh = false) =>
        (fresh ? Effect.andThen(live.refreshSteps, live.glanceFor(phone)) : live.glanceFor(phone)).pipe(Effect.catchCause(() => Effect.succeed(null))),
      row: live.row,
    };
  });

