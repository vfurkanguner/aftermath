import { NotFound, type ResolverId } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { attachmentOwner, projectExists, projectOfCard, projectOfThread, projectOfWorktree } from "../db/remote-grants.js";
import type { RemoteCaller } from "./signing.js";

/*
 * Resolvers (remote-access spec, "Access table"): a `project`-class payload → the project it acts
 * in, read from the server's own rows (a thread, card, terminal or worktree id); a payload's
 * `projectId` is only ever checked against the projects table. A resolution carries the denial to
 * use when the project is not granted: the very `NotFound` a missing id gets (same `what`, same
 * `id`), so a person cannot tell "exists but not yours" from "does not exist".
 */

export interface Resolution {
  /** The project to check; null: nothing to check (the caller's own pending upload). */
  readonly projectId: string | null;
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
}

type Payload = Readonly<Record<string, unknown>>;

const notFound = (what: string, id: string) => new NotFound({ what, id });

/** A string field of the payload (the schema already decoded it; anything else reads as ""). */
const field = (payload: Payload, key: string): string => {
  const value = payload[key];
  return typeof value === "string" ? value : "";
};

const at = (what: string, id: string, projectId: string | undefined): Effect.Effect<Resolution, NotFound> =>
  projectId === undefined ? Effect.fail(notFound(what, id)) : Effect.succeed({ projectId, denial: notFound(what, id), secondary: Effect.void });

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
  const thread = (id: string) => withSql(projectOfThread(id)).pipe(Effect.flatMap((p) => at("thread", id, p)));
  const card = (id: string) => withSql(projectOfCard(id)).pipe(Effect.flatMap((p) => at("card", id, p)));
  switch (resolver) {
    case "project":
      return Effect.gen(function* () {
        const projectId = field(payload, "projectId");
        if (!(yield* withSql(projectExists(projectId)))) return yield* notFound("project", projectId);
        // A thread named beside the project must be that project's: the project id alone never decides.
        const threadId = payload.threadId;
        const secondary =
          typeof threadId === "string"
            ? withSql(projectOfThread(threadId)).pipe(
                Effect.flatMap((ofThread) => (ofThread === projectId ? Effect.void : Effect.fail(notFound("thread", threadId)))),
              )
            : Effect.void;
        return { projectId, denial: notFound("project", projectId), secondary };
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
      return withSql(projectOfWorktree(id)).pipe(Effect.flatMap((p) => at("worktree", id, p)));
    }
    case "media-source":
      return Effect.gen(function* () {
        const source = (payload.source ?? {}) as Payload;
        switch (source.kind) {
          case "path":
            return yield* thread(field(source, "threadId"));
          case "test-screenshot":
            return yield* card(field(source, "cardId"));
          default: {
            const id = field(source, "attachmentId");
            const row = yield* withSql(attachmentOwner(id));
            if (row === undefined) return yield* notFound("attachment", id);
            // Sent in a chat, or an image of a card: that chat's (card's) project decides.
            const missing = () => notFound("attachment", id);
            if (row.threadId !== null) return { ...(yield* Effect.mapError(thread(row.threadId), missing)), denial: missing() };
            if (row.cardId !== null) return { ...(yield* Effect.mapError(card(row.cardId), missing)), denial: missing() };
            // Still pending and no card's: only its uploader may see it.
            if (row.accountId === caller.accountId) return { projectId: null, denial: missing(), secondary: Effect.void };
            return yield* notFound("attachment", id);
          }
        }
      });
  }
};
