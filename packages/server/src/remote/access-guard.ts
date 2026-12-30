import {
  AccessGuard,
  AccessRemoved,
  type AccessClass,
  APP_SCOPE,
  BOT_READ_TAGS,
  BOT_TALK_TAGS,
  guestMayCall,
  NotFound,
  OWN_UPLOAD_TAGS,
  projectPermissionFor,
  REMOTE_ACCESS,
  type ThreadMoveRefused,
} from "@aftermath/contracts";
import { Deferred, Duration, Effect, Layer, Option } from "effect";
import { type Rpc, RpcSchema } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { DeviceService } from "../device/device-service.js";
import { AttachmentStore } from "../media/attachment-store.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { RemoteAccessRegistry } from "./registry.js";
import { isBackgroundCall, recordAccessCheck, remoteCallClosed, remoteCallOpened } from "./remote-stats.js";
import { botAccess, isHiddenFrom } from "../db/remote-grants.js";
import { ownUpload, type ResolverDeps, resolveProject } from "./resolvers.js";

export { Caller, type CallerValue, currentGuest, currentRemote, guestCallerOf, LOCAL_CALLER, localCallerMiddleware, remoteCallerOf } from "./caller.js";
import { Caller, type GuestCaller } from "./caller.js";

/*
 * The access guard (remote-access spec, "Access table, project grants and attribution"): one RPC
 * middleware over the served group. It reads who is calling (`Caller`: this Mac's own window, or a
 * paired device whose signed upgrade the LAN listener verified) and the tag's class in
 * `REMOTE_ACCESS`:
 *
 * - `Local`: everything, unchanged;
 * - remote, `host-only`: refused; `owner-remote`: the owner's Macs only; `open`: anyone paired (an
 *   upload by id only by its own account); `project`: the owner's Macs, or a person whose grants
 *   hold the project the payload resolves to with the permission the tag needs
 *   (`projectPermissionFor`: read, write or board management); `filtered`: passes (the handler's filter, `filters.ts`,
 *   narrows what a person sees).
 *
 * Cloud 4c: a `Guest` (a guest link's bound browser) is refused every tag but `GUEST_TAGS`, whatever
 * its `REMOTE_ACCESS` class; an allowed call runs only while its link is alive (not expired, not
 * revoked, still this browser's), checked before the handler and again after a unary result.
 *
 * Every refusal is a `NotFound`: for a resolved id, exactly the one a missing id gets; for a tag the
 * caller may not use, `{ what: "rpc", id: <tag> }`. A remote caller's streams are registered with
 * the `RemoteAccessRegistry` under their project (or `"app"`): an ungrant or a revocation ends them
 * with `AccessRemoved { projectId }`. No caller at all (a route mounted without one) is a defect:
 * the guard fails closed, never open.
 */

const RPC_WHAT = "rpc";
const NO_CALLER = "access guard: a request reached the RPC server with no caller";

const refuse = (tag: string) => Effect.fail(new NotFound({ what: RPC_WHAT, id: tag }));

/**
 * Cloud 4c, the guest class: only `GUEST_TAGS`, and only while the link is alive (checked before the
 * handler runs and again before a result leaves). Every refusal is the bare `NotFound` an unknown tag gets.
 */
export const guardGuest = <A, E, R>(
  guest: GuestCaller,
  tag: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | NotFound, R> =>
  Effect.gen(function* () {
    if (!guestMayCall(tag)) return yield* refuse(tag);
    if (!(yield* guest.alive)) return yield* refuse(tag);
    const result = yield* effect;
    if (!(yield* guest.alive)) return yield* refuse(tag);
    return result;
  });

export interface AccessGuardOptions {
  /**
   * E2E only (`AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS`): every remote call, once registered and past
   * its grant check, waits this long before its handler runs, so a test can ungrant meanwhile.
   */
  readonly checkDelayMs?: number | undefined;
  /**
   * Runs a call of the owner's about a thread that works on another machine over there instead of on
   * the copy here (`ThreadMoveShape.elsewhere`); undefined until that service is up.
   */
  readonly elsewhere?: (() => Elsewhere | undefined) | undefined;
}
export type Elsewhere = <A, E, R>(rpc: Rpc.AnyWithProps, payload: unknown, here: Effect.Effect<A, E, R>) => Effect.Effect<A, E | NotFound | ThreadMoveRefused, R>;

export const accessGuardLayer = (options: AccessGuardOptions = {}) =>
  Layer.effect(
  AccessGuard,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const registry = yield* RemoteAccessRegistry;
    const terminals = yield* TerminalService;
    const store = yield* AttachmentStore;
    const devices = yield* DeviceService;
    const isHidden = (accountId: string, threadId: string) => Effect.provideService(isHiddenFrom(accountId, threadId), SqlClient.SqlClient, sql);
    const deps: ResolverDeps = {
      sql,
      projectOfTerminal: (terminalId) =>
        Effect.map(terminals.list, (list) => list.find((t) => t.terminalId === terminalId)?.projectId ?? undefined),
      uploaderOf: (attachmentId) => store.uploaderOf(attachmentId),
      chatOfDeviceSession: (deviceSessionId) => devices.chatOfSession(deviceSessionId),
      deviceSessionGrantee: (deviceSessionId) => devices.grantedToOf(deviceSessionId),
      granted: (caller, projectId, need) => registry.isGranted(caller.accountId, caller.isOwner, projectId, need),
    };

    return AccessGuard.of((handler, { rpc, payload, headers }) =>
      Effect.gen(function* () {
        const caller = yield* Effect.serviceOption(Caller);
        if (Option.isNone(caller)) return yield* Effect.die(new Error(NO_CALLER));
        const elsewhere = options.elsewhere?.();
        const owner = caller.value._tag === "Local" || (caller.value._tag === "Remote" && caller.value.remote.isOwner);
        const effect = owner && elsewhere !== undefined ? elsewhere(rpc, payload, handler) : handler;
        if (caller.value._tag === "Local") return yield* effect;
        if (caller.value._tag === "Guest") return yield* guardGuest(caller.value.guest, rpc._tag, effect);
        const remote = caller.value.remote;
        // Task 13 (perf): this call's access/grant resolution, guard entry to its check passed.
        const startedAt = performance.now();
        const checked = Effect.sync(() => recordAccessCheck(performance.now() - startedAt));
        const tag = rpc._tag;
        const cls: AccessClass | undefined = (REMOTE_ACCESS as Readonly<Record<string, AccessClass>>)[tag];
        const isStream = RpcSchema.isStreamSchema(rpc.successSchema);

        /**
         * Registers the call under `scope`, then runs `check` and the handler raced against the
         * registry's interrupt (`AccessRemoved`). Registered FIRST: an ungrant either lands before
         * the check (which then reads the deleted row) or finds the entry (the registry writes the
         * database before it interrupts). Unary calls too: one past the check when an ungrant lands
         * is cut, so neither its result nor a cap it would mint reaches the ungranted account; and a
         * unary result is returned only if the grant still holds after it was computed.
         */
        const run = (scope: string, check: Effect.Effect<void, NotFound> = Effect.void, stillGranted: Effect.Effect<boolean> = Effect.succeed(true), about?: { readonly threadId: string; readonly gone: NotFound }) =>
          Effect.scoped(
            Effect.gen(function* () {
              // Cloud 3: a person using this host remotely (the heartbeat's `active`).
              if (!isBackgroundCall(headers)) yield* Effect.acquireRelease(Effect.sync(() => remoteCallOpened()), () => Effect.sync(() => remoteCallClosed()));
              const removed = yield* Deferred.make<void>();
              yield* registry.register(remote.accountId, scope, Deferred.succeed(removed, undefined).pipe(Effect.asVoid), remote.deviceId, about?.threadId);
              const accessRemoved = new AccessRemoved({ projectId: scope });
              /** Why it ended: the thread is no longer shared (it is gone, the project stays), or the grant was taken away. */
              const ended = about === undefined ? Effect.fail(accessRemoved) : Effect.flatMap(isHidden(remote.accountId, about.threadId), (gone) => Effect.fail(gone ? about.gone : accessRemoved));
              // E2E only: holds every remote call past its check, so a test can ungrant meanwhile.
              const hold = options.checkDelayMs === undefined ? Effect.void : Effect.sleep(Duration.millis(options.checkDelayMs));
              const guarded = isStream
                ? check.pipe(Effect.tap(() => checked), Effect.andThen(hold), Effect.andThen(effect))
                : check.pipe(
                    Effect.tap(() => checked),
                    Effect.andThen(hold),
                    Effect.andThen(effect),
                    Effect.tap(() => Effect.flatMap(stillGranted, (granted) => (granted ? Effect.void : ended))),
                  );
              return yield* Effect.raceFirst(guarded, Deferred.await(removed).pipe(Effect.andThen(ended)));
            }),
          );

        if (cls === undefined) return yield* refuse(tag);
        switch (cls.kind) {
          case "host-only":
            return yield* refuse(tag);
          case "owner-remote":
            return remote.isOwner ? yield* run(APP_SCOPE) : yield* refuse(tag);
          case "open": {
            if (!remote.isOwner && OWN_UPLOAD_TAGS.has(tag)) {
              const attachmentId = (payload as { attachmentId?: unknown }).attachmentId;
              yield* ownUpload(deps, remote, typeof attachmentId === "string" ? attachmentId : "");
            }
            return yield* run(APP_SCOPE);
          }
          case "filtered":
            return yield* run(APP_SCOPE);
          case "project": {
            if (remote.isOwner) return yield* run(APP_SCOPE);
            const resolution = yield* resolveProject(cls.resolve, payload as Readonly<Record<string, unknown>>, remote, deps);
            if (resolution.projectId === null) return yield* run(APP_SCOPE, resolution.secondary);
            const projectId = resolution.projectId;
            // The grant first, then the payload's other ids: an ungranted project answers exactly as
            // a missing one, whatever else the payload names. Cloud 4: the grant must also hold the
            // permission this RPC needs (reading, writing or managing the board); one that does not
            // answers the same way.
            const { threadId } = resolution;
            // A bot's conversation is for those the bot is shared with: they read it and talk in it,
            // whatever else they may do in the project, and nothing more.
            const can = resolution.threadId === undefined ? undefined : yield* Effect.provideService(botAccess(remote.accountId, resolution.threadId), SqlClient.SqlClient, sql);
            const talks = can !== undefined && can !== null && BOT_TALK_TAGS.has(tag);
            if (can !== undefined && !talks && (can === null || !BOT_READ_TAGS.has(tag))) return yield* Effect.fail(new NotFound({ what: "thread", id: resolution.threadId! }));
            const inProject = registry.isGranted(remote.accountId, false, projectId, talks ? "project.read" : projectPermissionFor(tag));
            const inCheck = inProject.pipe(Effect.flatMap((ok) => (ok ? resolution.secondary : Effect.fail(resolution.denial))));
            if (threadId === undefined) return yield* run(projectId, inCheck, inProject);
            // A thread no longer shared answers as a missing thread, also when the payload names its
            // project: "project not found" would tell the two apart.
            const gone = resolution.denial.what === "project" ? new NotFound({ what: "thread", id: threadId }) : resolution.denial;
            const hidden = isHidden(remote.accountId, threadId);
            const check = Effect.andThen(inCheck, Effect.flatMap(hidden, (is) => (is ? Effect.fail(gone) : Effect.void)));
            const granted = Effect.flatMap(inProject, (ok) => (ok ? Effect.map(hidden, (is) => !is) : Effect.succeed(false)));
            return yield* run(projectId, check, granted, { threadId, gone });
          }
        }
      }),
    );
  }),
  );
