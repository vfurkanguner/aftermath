import type { Actor } from "@aftermath/contracts";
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

/**
 * Cloud 4c: a guest link's bound browser. It reaches one chat (`threadId`) through the guest route
 * only; the access guard refuses it every tag but `GUEST_TAGS`, and asks `alive` on each call (an
 * expired or revoked link, or another browser, ends it).
 */
export interface GuestCaller {
  readonly linkId: string;
  readonly threadId: string;
  readonly alive: Effect.Effect<boolean>;
}

export type CallerValue =
  | { readonly _tag: "Local" }
  | { readonly _tag: "Remote"; readonly remote: RemoteCaller }
  | { readonly _tag: "Guest"; readonly guest: GuestCaller };

/** Who is calling: this Mac's own window (the loopback app), or a paired device (the LAN app). */
export class Caller extends Context.Service<Caller, CallerValue>()("aftermath/Caller") {}

export const LOCAL_CALLER: CallerValue = { _tag: "Local" };
export const remoteCallerOf = (remote: RemoteCaller): CallerValue => ({ _tag: "Remote", remote });
export const guestCallerOf = (guest: GuestCaller): CallerValue => ({ _tag: "Guest", guest });

/** The guest of the current request, if it is one (the guest handlers only). */
export const currentGuest: Effect.Effect<GuestCaller | undefined> = Effect.map(Effect.serviceOption(Caller), (c) =>
  Option.isSome(c) && c.value._tag === "Guest" ? c.value.guest : undefined,
);

/** The remote caller of the current request, if any (handlers: uploads, `AddProject`, filters). */
export const currentRemote: Effect.Effect<RemoteCaller | undefined> = Effect.map(Effect.serviceOption(Caller), (c) =>
  Option.isSome(c) && c.value._tag === "Remote" ? c.value.remote : undefined,
);

/**
 * Who the current request acts as, for attribution (remote-access Task 11): a paired account, named
 * as this host stored it (`remote_accounts.name`, read by the signature check from the device's
 * account row, never from the request); undefined for this Mac's own window.
 */
export const currentActor: Effect.Effect<Actor | undefined> = Effect.map(currentRemote, (remote) =>
  remote === undefined ? undefined : { accountId: remote.accountId, name: remote.name, remote: true },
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
