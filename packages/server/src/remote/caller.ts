import { Context, Effect, Option } from "effect";
import { HttpRouter } from "effect/http";
import type { RemoteCaller } from "./signing.js";

/*
 * Who is calling an RPC (remote-access spec, "Access table"): this Mac's own window (the loopback
 * app provides `Local` on every route) or a paired device (the LAN app provides the `RemoteCaller`
 * its signature check verified on the upgrade). The access guard reads it, and so do the handlers
 * that record or narrow by account (uploads, `AddProject`, the filters). Kept free of service
 * imports so any handler can read it.
 */

export type CallerValue = { readonly _tag: "Local" } | { readonly _tag: "Remote"; readonly remote: RemoteCaller };

/** Who is calling: this Mac's own window (the loopback app), or a paired device (the LAN app). */
export class Caller extends Context.Service<Caller, CallerValue>()("aftermath/Caller") {}

export const LOCAL_CALLER: CallerValue = { _tag: "Local" };
export const remoteCallerOf = (remote: RemoteCaller): CallerValue => ({ _tag: "Remote", remote });

/** The remote caller of the current request, if any (handlers: uploads, `AddProject`, filters). */
export const currentRemote: Effect.Effect<RemoteCaller | undefined> = Effect.map(Effect.serviceOption(Caller), (c) =>
  Option.isSome(c) && c.value._tag === "Remote" ? c.value.remote : undefined,
);

/** The loopback app's routes run as `Local` (its token guard already admitted them). */
export const localCallerMiddleware = HttpRouter.middleware((effect) => Effect.provideService(effect, Caller, LOCAL_CALLER), { global: true });

/**
 * The projects a non-owner's request may see (remote access, Task 9): provided by the access
 * filters around a handler, read by queries that apply a limit (search, usage's top threads) so
 * ungranted rows never take a slot. Absent: every project (this Mac's window, the owner's Macs).
 */
export class ProjectScope extends Context.Service<ProjectScope, ReadonlyArray<string>>()("aftermath/ProjectScope") {}

/** The current request's project scope, or undefined (no scope: every project). */
export const currentProjectScope: Effect.Effect<ReadonlyArray<string> | undefined> = Effect.map(Effect.serviceOption(ProjectScope), (s) =>
  Option.isSome(s) ? s.value : undefined,
);
