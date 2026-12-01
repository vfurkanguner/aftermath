import {
  AccessGuard,
  AccessRemoved,
  type AccessClass,
  APP_SCOPE,
  NotFound,
  OWN_UPLOAD_TAGS,
  REMOTE_ACCESS,
} from "@aftermath/contracts";
import { Deferred, Duration, Effect, Layer, Option } from "effect";
import { RpcSchema } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { AttachmentStore } from "../media/attachment-store.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { RemoteAccessRegistry } from "./registry.js";
import { ownUpload, type ResolverDeps, resolveProject } from "./resolvers.js";

export { Caller, type CallerValue, currentRemote, LOCAL_CALLER, localCallerMiddleware, remoteCallerOf } from "./caller.js";
import { Caller } from "./caller.js";

/*
 * The access guard (remote-access spec, "Access table, project grants and attribution"): one RPC
 * middleware over the served group. It reads who is calling (`Caller`: this Mac's own window, or a
 * paired device whose signed upgrade the LAN listener verified) and the tag's class in
 * `REMOTE_ACCESS`:
 *
 * - `Local`: everything, unchanged;
 * - remote, `host-only`: refused; `owner-remote`: the owner's Macs only; `open`: anyone paired (an
 *   upload by id only by its own account); `project`: the owner's Macs, or a person whose grants
 *   hold the project the payload resolves to; `filtered`: passes (the handler's filter, `filters.ts`,
 *   narrows what a person sees).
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

export interface AccessGuardOptions {
  /**
   * E2E only (`AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS`): a stream's grant check waits this long after
   * the stream is registered, so a test can ungrant inside that window.
   */
  readonly checkDelayMs?: number | undefined;
}

export const accessGuardLayer = (options: AccessGuardOptions = {}) =>
  Layer.effect(
  AccessGuard,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const registry = yield* RemoteAccessRegistry;
    const terminals = yield* TerminalService;
    const store = yield* AttachmentStore;
    const deps: ResolverDeps = {
      sql,
      projectOfTerminal: (terminalId) =>
        Effect.map(terminals.list, (list) => list.find((t) => t.terminalId === terminalId)?.projectId ?? undefined),
      uploaderOf: (attachmentId) => store.uploaderOf(attachmentId),
    };

    return AccessGuard.of((effect, { rpc, payload }) =>
      Effect.gen(function* () {
        const caller = yield* Effect.serviceOption(Caller);
        if (Option.isNone(caller)) return yield* Effect.die(new Error(NO_CALLER));
        if (caller.value._tag === "Local") return yield* effect;
        const remote = caller.value.remote;
        const tag = rpc._tag;
        const cls: AccessClass | undefined = (REMOTE_ACCESS as Readonly<Record<string, AccessClass>>)[tag];
        const isStream = RpcSchema.isStreamSchema(rpc.successSchema);

        /**
         * Runs `check` then the handler. A stream is registered under `scope` FIRST and checked after,
         * so an ungrant can never land between the check and the registration unseen: either the
         * check already reads it, or its interrupt finds the entry (the registry writes the database
         * before it interrupts). The registry's interrupt ends it with `AccessRemoved`.
         */
        const run = (scope: string, check: Effect.Effect<void, NotFound> = Effect.void) =>
          isStream
            ? Effect.scoped(
                Effect.gen(function* () {
                  const removed = yield* Deferred.make<void>();
                  yield* registry.register(remote.accountId, scope, Deferred.succeed(removed, undefined).pipe(Effect.asVoid), remote.deviceId);
                  const delay = options.checkDelayMs === undefined ? Effect.void : Effect.sleep(Duration.millis(options.checkDelayMs));
                  return yield* Effect.raceFirst(
                    delay.pipe(Effect.andThen(check), Effect.andThen(effect)),
                    Deferred.await(removed).pipe(Effect.andThen(Effect.fail(new AccessRemoved({ projectId: scope })))),
                  );
                }),
              )
            : check.pipe(Effect.andThen(effect));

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
            // a missing one, whatever else the payload names.
            const check = registry
              .isGranted(remote.accountId, false, projectId)
              .pipe(Effect.flatMap((granted) => (granted ? resolution.secondary : Effect.fail(resolution.denial))));
            return yield* run(projectId, check);
          }
        }
      }),
    );
  }),
  );
