import { NotFound, type ProjectPermission, projectPermissionFor, type ResolverId } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { attachmentOwner, projectExists, projectOfCard, projectOfDesignFor, projectOfThreadFor, projectOfWorktreeFor } from "../db/remote-grants.js";
import type { RemoteCaller } from "./signing.js";

/*
 * Resolvers (remote-access spec, "Access table"): a `project`-class payload → the project it acts
 * in, read from the server's own rows (a thread, card, terminal or worktree id); a payload's
 * `projectId` is only ever checked against the projects table. A resolution carries the denial to
 * use when the project is not granted: the very `NotFound` a missing id gets (same `what`, same
 * `id`), so a person cannot tell "exists but not yours" from "does not exist". A thread not
 * shared with the caller resolves to no project at all: it is missing.
 */

export interface Resolution {
  /** The project to check; null: nothing to check (the caller's own pending upload). */
  readonly projectId: string | null;
  /** The thread it is about, if any: no longer shared, the call ends as for a missing one. */
  readonly threadId?: string;
  /** What an ungranted project answers: exactly what a missing id answers. */
  readonly denial: NotFound;
  /**
   * The payload's other ids (a thread beside its project, uploads beside a thread or card): checked
   * only once the project is granted, so a hidden project and a missing one answer alike whatever
   * else the payload names.
   */
  readonly secondary: Effect.Effect<void, NotFound>;
}

export interface ResolverDeps {
  readonly sql: SqlClient.SqlClient;
  /** The terminal's project; undefined for a terminal that does not exist (or has no project). */
  readonly projectOfTerminal: (terminalId: string) => Effect.Effect<string | undefined>;
  /** An upload's account: `Some(null)` for this Mac's own window, `None` when there is no such upload. */
  readonly uploaderOf: (attachmentId: string) => Effect.Effect<Option.Option<string | null>>;
  /** Task 12: the chat a live device session belongs to; undefined for no such (or an ended) session. */
  readonly chatOfDeviceSession: (deviceSessionId: string) => string | undefined;
  /** Task 12 fix round 1: the paired account a live session's current capability was granted to. */
  readonly deviceSessionGrantee: (deviceSessionId: string) => string | undefined;
  /** Task 12: is `projectId` granted to `caller` now (a second project a payload names)? */
  readonly granted: (caller: RemoteCaller, projectId: string, need?: ProjectPermission) => Effect.Effect<boolean>;
}

type Payload = Readonly<Record<string, unknown>>;

const notFound = (what: string, id: string) => new NotFound({ what, id });
/** Task 12: what a chat key and a device session are called in a `NotFound`. */
const CHAT_WHAT = "chat";
const DEVICE_SESSION_WHAT = "device-session";

/** A string field of the payload (the schema already decoded it; anything else reads as ""). */
const field = (payload: Payload, key: string): string => {
  const value = payload[key];
  return typeof value === "string" ? value : "";
};

const at = (what: string, id: string, projectId: string | undefined, threadId?: string): Effect.Effect<Resolution, NotFound> =>
  projectId === undefined
    ? Effect.fail(notFound(what, id))
    : Effect.succeed({ projectId, denial: notFound(what, id), secondary: Effect.void, ...(threadId === undefined ? {} : { threadId }) });

/** A non-owner may only use its own account's uploads; anything else is a missing attachment. */
export const ownUpload = (deps: ResolverDeps, caller: RemoteCaller, attachmentId: string): Effect.Effect<void, NotFound> =>
  deps.uploaderOf(attachmentId).pipe(
    Effect.flatMap((uploader) =>
      Option.isSome(uploader) && uploader.value === caller.accountId ? Effect.void : Effect.fail(notFound("attachment", attachmentId)),
    ),
  );

export const resolveProject = (
  resolver: ResolverId,
  payload: Payload,
  caller: RemoteCaller,
  deps: ResolverDeps,
): Effect.Effect<Resolution, NotFound> => {
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, deps.sql);
  const thread = (id: string) => withSql(projectOfThreadFor(caller.accountId, id)).pipe(Effect.flatMap((p) => at("thread", id, p, id)));
  const card = (id: string) => withSql(projectOfCard(id)).pipe(Effect.flatMap((p) => at("card", id, p)));
  /**
   * Task 12: a device-panel chat key is a thread id (its project) or a draft key, which has no
   * project and so is never a person's. Missing and draft answer alike.
   */
  const chat = (key: string) => withSql(projectOfThreadFor(caller.accountId, key)).pipe(Effect.flatMap((p) => at(CHAT_WHAT, key, p, key)));
  /** A live session's chat's project; an ended, unknown or draft-held session is a missing one. */
  const session = (id: string) => {
    const key = deps.chatOfDeviceSession(id);
    const missing = notFound(DEVICE_SESSION_WHAT, id);
    if (key === undefined) return Effect.fail(missing);
    return Effect.mapError(chat(key), () => missing).pipe(Effect.map((r) => ({ ...r, denial: missing })));
  };
  /** An attachment: sent in a chat or an image of a card, that project's; still pending, its uploader's only. */
  const attachment = (id: string): Effect.Effect<Resolution, NotFound> =>
    Effect.gen(function* () {
      const row = yield* withSql(attachmentOwner(id));
      if (row === undefined) return yield* notFound("attachment", id);
      const missing = () => notFound("attachment", id);
      if (row.threadId !== null) return { ...(yield* Effect.mapError(thread(row.threadId), missing)), denial: missing() };
      if (row.cardId !== null) return { ...(yield* Effect.mapError(card(row.cardId), missing)), denial: missing() };
      if (row.accountId === caller.accountId) return { projectId: null, denial: missing(), secondary: Effect.void };
      return yield* notFound("attachment", id);
    });
  switch (resolver) {
    case "project":
      return Effect.gen(function* () {
        const projectId = field(payload, "projectId");
        if (!(yield* withSql(projectExists(projectId)))) return yield* notFound("project", projectId);
        // A thread named beside the project must be that project's: the project id alone never decides.
        const threadId = payload.threadId;
        const secondary =
          typeof threadId === "string"
            ? withSql(projectOfThreadFor(caller.accountId, threadId)).pipe(
                Effect.flatMap((ofThread) => (ofThread === projectId ? Effect.void : Effect.fail(notFound("thread", threadId)))),
              )
            : Effect.void;
        return { projectId, denial: notFound("project", projectId), secondary, ...(typeof threadId === "string" ? { threadId } : {}) };
      });
    case "thread":
    case "approval":
      return thread(field(payload, "threadId"));
    case "thread-attachments":
      return Effect.gen(function* () {
        const resolution = yield* thread(field(payload, "threadId"));
        const ids = Array.isArray(payload.attachmentIds) ? (payload.attachmentIds as ReadonlyArray<string>) : [];
        return { ...resolution, secondary: Effect.forEach(ids, (id) => ownUpload(deps, caller, id), { discard: true }) };
      });
    case "card":
      return card(field(payload, "cardId"));
    case "card-attachment":
      return Effect.gen(function* () {
        const resolution = yield* card(field(payload, "cardId"));
        return { ...resolution, secondary: ownUpload(deps, caller, field(payload, "attachmentId")) };
      });
    case "terminal": {
      const id = field(payload, "terminalId");
      return deps.projectOfTerminal(id).pipe(Effect.flatMap((p) => at("terminal", id, p)));
    }
    case "worktree": {
      const id = field(payload, "worktreeId");
      return withSql(projectOfWorktreeFor(caller.accountId, id)).pipe(Effect.flatMap((p) => at("worktree", id, p)));
    }
    case "media-source":
      return Effect.gen(function* () {
        const source = (payload.source ?? {}) as Payload;
        switch (source.kind) {
          case "path":
            return yield* thread(field(source, "threadId"));
          case "test-screenshot":
            return yield* card(field(source, "cardId"));
          default:
            return yield* attachment(field(source, "attachmentId"));
        }
      });
    case "attachment":
      return attachment(field(payload, "attachmentId"));
    case "design": {
      const id = field(payload, "id");
      return withSql(projectOfDesignFor(caller.accountId, id)).pipe(Effect.flatMap((found) => at("artifact", id, found?.projectId, found?.threadId)));
    }
    case "chat-key":
      return chat(field(payload, "chatKey"));
    case "device-session": {
      // Input and close (fix round 1, I2): only on a session whose capability this account was
      // granted (its own open or take-over). Another chat's session, whose id `DeviceInUse` names,
      // is taken over first (attributed), never driven or closed from outside; it reads as missing.
      // A `secondary` (fix round 2): checked after the guard registers the call, never before.
      const id = field(payload, "deviceSessionId");
      return Effect.map(session(id), (resolution) => ({
        ...resolution,
        secondary: Effect.suspend(() =>
          deps.deviceSessionGrantee(id) === caller.accountId ? Effect.void : Effect.fail(notFound(DEVICE_SESSION_WHAT, id)),
        ),
      }));
    }
    case "device-take-over":
      return Effect.gen(function* () {
        const resolution = yield* session(field(payload, "deviceSessionId"));
        // Where it goes must be one of the caller's projects too (checked once the session's is),
        // with the permission the take-over needs there (Cloud 4: driving a device is writing).
        const key = field(payload, "chatKey");
        const target = chat(key).pipe(
          // `chat` resolves to a project or fails: there is always one to check.
          Effect.flatMap((to) => Effect.flatMap(deps.granted(caller, to.projectId ?? "", projectPermissionFor("TakeOverDevice")), (ok) => (ok ? Effect.void : Effect.fail(to.denial)))),
        );
        return { ...resolution, secondary: target };
      });
  }
};
