import { userInfo } from "node:os";
import { type Actor, DbError, GuestMessageRejected, GuestRpcs, guestAttribution, NotFound } from "@aftermath/contracts";
import { Clock, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import { ChatService } from "../chat/chat-service.js";
import { currentGuest, currentRemote } from "./caller.js";
import * as store from "./guest-links.js";
import type { GuestReach } from "./guest-links.js";
import { RemoteService } from "./remote-service.js";

/*
 * Cloud 4c, the guest link RPCs. The owner's six (create, list, revoke; the held messages, Send,
 * Dismiss) are `OWNER_REMOTE` in `REMOTE_ACCESS`; the guest's two answer only a `Guest` caller (the
 * guard lets a guest reach nothing else) and read the chat the link is bound to, never a payload id.
 */

const dbError = (rpc: string) => (e: unknown) =>
  Effect.sync(() => console.error(`[server] guest links: ${rpc} failed`)).pipe(
    Effect.andThen(Effect.fail(new DbError({ message: e instanceof Error ? e.message : String(e) }))),
  );
const boundary =
  (rpc: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.catchDefect(dbError(rpc)));
const sqlErr =
  (rpc: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.catchTag("SqlError" as never, dbError(rpc) as never)) as Effect.Effect<A, Exclude<E, { _tag: "SqlError" }> | DbError, R>;

const notFound = (what: string, id: string) => new NotFound({ what, id });

/** The Mac's login name: only when no signed-in owner is known (a host not signed in). */
const osUserName = (): string => {
  try {
    return userInfo().username || "owner";
  } catch {
    return "owner";
  }
};

export const guestHandlersLayer = GuestRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const chat = yield* ChatService;
    const provide = Effect.provideService(SqlClient.SqlClient, sql);
    // Optional, so the handlers also run without them (tests): no routes, no signed-in name.
    const remoteService = yield* Effect.serviceOption(RemoteService);
    const auth = yield* Effect.serviceOption(AuthService);
    /**
     * Who "<owner>" is in "guest via <owner>": the owner's remote Mac's account name, else the
     * signed-in owner's account name (as the other attributions name people), else the Mac's
     * login name.
     */
    const ownerName = Effect.gen(function* () {
      const remote = yield* currentRemote;
      if (remote !== undefined) return remote.name;
      if (Option.isSome(auth)) {
        const owner = yield* auth.value.owner.pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(owner) && owner.value.name.trim() !== "") return owner.value.name;
      }
      return osUserName();
    });
    /** Where a guest on another device opens a link: this host's own reachable routes. */
    const reach = Option.isSome(remoteService) ? remoteService.value.guestReach : Effect.succeed<GuestReach>({ routes: [], unreachable: "remote-off" });
    const guestOnly = Effect.flatMap(currentGuest, (guest) => (guest === undefined ? Effect.fail(notFound("rpc", "guest")) : Effect.succeed(guest)));
    /** The bound link of the calling guest, alive (the guard checked; re-read for the row). */
    const guestLink = Effect.gen(function* () {
      const guest = yield* guestOnly;
      const row = yield* store.linkById(guest.linkId);
      const now = yield* Clock.currentTimeMillis;
      if (row === undefined || !store.linkAlive(row, now)) return yield* Effect.fail(notFound("guest-link", guest.linkId));
      return row;
    });

    return {
      CreateGuestLink: ({ threadId, hours }) =>
        Effect.gen(function* () {
          if (!(yield* store.threadExists(threadId))) return yield* Effect.fail(notFound("thread", threadId));
          const created = yield* store.createLink(threadId, hours, yield* Clock.currentTimeMillis);
          const { routes, unreachable } = yield* reach;
          const urls = store.guestLinkUrls(routes, created.token);
          // Routes that all turn out unusable (loopback only) leave the owner with remote access to fix.
          return { ...created, urls, unreachable: urls.length > 0 ? null : (unreachable ?? "remote-off") };
        }).pipe(sqlErr("CreateGuestLink"), provide, boundary("CreateGuestLink")),
      ListGuestLinks: ({ threadId }) =>
        Effect.map(store.linksOfThread(threadId), (rows) => rows.map(store.toGuestLink)).pipe(sqlErr("ListGuestLinks"), provide, boundary("ListGuestLinks")),
      RevokeGuestLink: ({ linkId }) =>
        Effect.gen(function* () {
          if (!(yield* store.revokeLink(linkId, yield* Clock.currentTimeMillis))) return yield* Effect.fail(notFound("guest-link", linkId));
        }).pipe(sqlErr("RevokeGuestLink"), provide, boundary("RevokeGuestLink")),
      ListHeldGuestMessages: ({ threadId }) => store.heldOfThread(threadId).pipe(sqlErr("ListHeldGuestMessages"), provide, boundary("ListHeldGuestMessages")),
      SendGuestMessage: ({ id }) =>
        Effect.gen(function* () {
          const held = yield* store.decideHeld(id, "sent");
          if (held === undefined) return yield* Effect.fail(notFound("guest-message", id));
          const actor: Actor = { accountId: `guest:${held.linkId}`, name: guestAttribution(yield* ownerName), remote: true };
          // Only Send makes it a turn: now when the chat is idle, else next in its queue. Sent by the
          // owner, so it runs as the owner's (the guest is only named).
          const sent = chat.sendMessage(held.threadId, held.text, [], actor, true).pipe(
            Effect.asVoid,
            Effect.catchTag("ThreadBusy", () => Effect.asVoid(chat.queueMessage(held.threadId, held.text, [], actor, true))),
          );
          yield* sent.pipe(
            Effect.catch((e) => store.undecideHeld(id).pipe(Effect.ignore, Effect.andThen(Effect.fail(e._tag === "NotFound" ? e : notFound("thread", held.threadId))))),
          );
        }).pipe(sqlErr("SendGuestMessage"), provide, boundary("SendGuestMessage")),
      DismissGuestMessage: ({ id }) =>
        Effect.gen(function* () {
          if ((yield* store.decideHeld(id, "dismissed")) === undefined) return yield* Effect.fail(notFound("guest-message", id));
        }).pipe(sqlErr("DismissGuestMessage"), provide, boundary("DismissGuestMessage")),
      GuestReadChat: () =>
        Effect.gen(function* () {
          const link = yield* guestLink;
          const view = yield* store.readGuestChat(link);
          if (view === undefined) return yield* Effect.fail(notFound("thread", link.thread_id));
          return view;
        }).pipe(sqlErr("GuestReadChat"), provide, boundary("GuestReadChat")),
      GuestProposeMessage: ({ text }) =>
        Effect.gen(function* () {
          const link = yield* guestLink;
          const waiting = yield* store.heldOfLink(link.id);
          const problem = store.proposeProblem(text, waiting.length);
          if (problem !== null) return yield* Effect.fail(new GuestMessageRejected({ reason: problem }));
          return yield* store.insertHeld(link.id, link.thread_id, text.trim(), yield* Clock.currentTimeMillis);
        }).pipe(sqlErr("GuestProposeMessage"), provide, boundary("GuestProposeMessage")),
    };
  }),
);
