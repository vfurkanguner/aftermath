import { APP_SCOPE } from "@aftermath/contracts";
import { Context, Duration, Effect, Exit, Layer, Option, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { isHiddenFrom, projectOfThread, projectOfThreadFor } from "../db/remote-grants.js";
import { Caller } from "./caller.js";
import { RemoteAccessRegistry } from "./registry.js";

/*
 * The capability routes under grants (remote-access spec, "Capability routes"; Task 12). Every cap
 * minted records its project (or `"app"` for the attachments dir, then only its uploader may use
 * it). `/files`, `/device` and `/test-report` ask here on every request (and the device stream on
 * every frame batch, through `hold`'s flag): this Mac's own window and the owner's Macs are served
 * every cap; another account only a cap of a project it is granted now. A refusal is the route's
 * own "no such cap" answer, so a cap for another project reads like one that never existed.
 *
 * A served request of a remote account is held in the `RemoteAccessRegistry` under its project
 * (the owner's under `"app"`) while it streams: an ungrant or a revocation runs `onRemoved`, which
 * ends the response or socket at once (well inside `REMOTE_REVOKE_REACH_MS`).
 *
 * The same rule decides which device-panel chats a person may see (`seesChat`): a thread of a
 * granted project. A draft chat has no project yet, so it is never a person's.
 */

/** What a cap was minted for. `null`: nothing recorded, so the owner's only. */
export type CapProject =
  | { readonly kind: "project"; readonly projectId: string; readonly threadId?: string }
  | { readonly kind: "app"; readonly uploader: string | null }
  | null;

export const capOfProject = (projectId: string, threadId?: string): CapProject => ({ kind: "project", projectId, ...(threadId === undefined ? {} : { threadId }) });
export const capOfApp = (uploader: string | null): CapProject => ({ kind: "app", uploader });

export interface CapAccessShape {
  /** May the current request's caller use a cap minted for `cap`? (No caller at all: never.) */
  readonly allows: (cap: CapProject) => Effect.Effect<boolean>;
  /**
   * Holds the current request (a remote caller's) in the registry under its project until the
   * returned release runs; `onRemoved` runs once if an ungrant or revocation ends it first. This
   * Mac's own window holds nothing.
   */
  readonly hold: (cap: CapProject, onRemoved: () => void) => Effect.Effect<() => void>;
  /** May the current caller see (and use) the device-panel chat `chatKey`? */
  readonly seesChat: (chatKey: string) => Effect.Effect<boolean>;
  /** A device-panel chat's project as a cap's (a draft has none: `null`, the owner's only). */
  readonly chatCap: (chatKey: string) => Effect.Effect<CapProject>;
  /**
   * E2E only (`AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS`, dev profile): a served cap request waits this
   * long right after its grant check, so a test can ungrant inside that window. Nothing otherwise.
   */
  readonly afterCheck: Effect.Effect<void>;
}

export class CapAccess extends Context.Service<CapAccess, CapAccessShape>()("aftermath/CapAccess") {}

/** Holds nothing: the release does nothing. */
const NOTHING = (): void => undefined;

export interface CapAccessOptions {
  /** E2E only: see `CapAccessShape.afterCheck`. */
  readonly checkDelayMs?: number | undefined;
}

export const capAccessLayer = (options: CapAccessOptions = {}) => Layer.effect(
  CapAccess,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const registry = yield* RemoteAccessRegistry;
    const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql);
    const caller = Effect.serviceOption(Caller);

    const allows: CapAccessShape["allows"] = (cap) =>
      Effect.gen(function* () {
        const who = yield* caller;
        // A route mounted without a caller is a wiring defect: fail closed.
        if (Option.isNone(who)) return false;
        if (who.value._tag === "Local") return true;
        // Cloud 4c: a guest reaches no capability route (files, devices, reports).
        if (who.value._tag === "Guest") return false;
        const remote = who.value.remote;
        if (remote.isOwner) return true;
        if (cap === null) return false;
        if (cap.kind === "app") return cap.uploader !== null && cap.uploader === remote.accountId;
        // No longer shared since the cap was minted.
        if (cap.threadId !== undefined && (yield* withSql(isHiddenFrom(remote.accountId, cap.threadId)))) return false;
        return yield* registry.isGranted(remote.accountId, false, cap.projectId);
      });

    const hold: CapAccessShape["hold"] = (cap, onRemoved) =>
      Effect.gen(function* () {
        const who = yield* caller;
        if (Option.isNone(who) || who.value._tag !== "Remote") return NOTHING;
        const remote = who.value.remote;
        const project = !remote.isOwner && cap !== null && cap.kind === "project" ? cap.projectId : APP_SCOPE;
        const threadId = !remote.isOwner && cap !== null && cap.kind === "project" ? cap.threadId : undefined;
        const scope = yield* Scope.make();
        let fired = false;
        const removed = Effect.sync(() => {
          if (fired) return;
          fired = true;
          onRemoved();
        });
        yield* registry.register(remote.accountId, project, removed, remote.deviceId, threadId).pipe(Scope.provide(scope));
        let released = false;
        return () => {
          if (released) return;
          released = true;
          Effect.runFork(Scope.close(scope, Exit.void));
        };
      });

    const seesChat: CapAccessShape["seesChat"] = (chatKey) =>
      Effect.gen(function* () {
        const who = yield* caller;
        if (Option.isNone(who) || who.value._tag === "Guest") return false;
        if (who.value._tag === "Local" || who.value.remote.isOwner) return true;
        const projectId = yield* withSql(projectOfThreadFor(who.value.remote.accountId, chatKey));
        return projectId !== undefined && (yield* registry.isGranted(who.value.remote.accountId, false, projectId));
      }).pipe(Effect.catchCause(() => Effect.succeed(false)));

    const chatCap: CapAccessShape["chatCap"] = (chatKey) =>
      withSql(projectOfThread(chatKey)).pipe(
        Effect.map((projectId) => (projectId === undefined ? null : capOfProject(projectId, chatKey))),
        Effect.catchCause(() => Effect.succeed(null)),
      );

    const afterCheck = options.checkDelayMs === undefined ? Effect.void : Effect.sleep(Duration.millis(options.checkDelayMs));

    return CapAccess.of({ allows, hold, seesChat, chatCap, afterCheck });
  }),
);
