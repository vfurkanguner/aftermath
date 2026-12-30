import { APP_SCOPE, type GrantChange, NotFound, type ProjectPermission, projectPart } from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { allProjectIds, findRemoteAccount, grantPermissionsOf, grantsOf, projectExists, replaceGrants } from "../db/remote-grants.js";
import { appendAudit } from "./audit.js";

/*
 * Live enforcement of project grants (remote-access spec, "Live enforcement"). Every server stream
 * a remote caller holds is registered here under `(accountId, projectId)` (or `"app"` for a stream
 * the account holds app-wide). An ungrant updates the database first, then runs the interrupt of
 * every matching stream at once (well inside `REMOTE_REVOKE_REACH_MS`); a revoked account or device
 * ends all of its streams. Every grant change is published, so filtered streams and
 * `WatchRemoteSelf` re-emit without a reconnect.
 */

export type GrantScope = string;

export interface RemoteAccessRegistryShape {
  /** Registers a stream until the scope closes; `interrupt` ends it (with `AccessRemoved`). */
  readonly register: (
    accountId: string,
    projectId: GrantScope,
    interrupt: Effect.Effect<void>,
    deviceId?: string,
    /** The thread it is about, when a person holds it (`endThread`). */
    threadId?: string,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Ends what people hold of a thread no longer shared (in the database already), but for its starter; the owner's go on. */
  readonly endThread: (threadId: string, starter?: string) => Effect.Effect<void>;
  /** Ends what `accountId` holds of a thread no longer theirs (in the database already). */
  readonly endThreadFor: (threadId: string, accountId: string) => Effect.Effect<void>;
  /** Ends `accountId`'s streams in `projectId` (the grant is already gone from the database). */
  readonly ungrant: (accountId: string, projectId: string) => Effect.Effect<void>;
  /** Ends every stream of the account. */
  readonly revokeAccount: (accountId: string) => Effect.Effect<void>;
  /** Ends every stream of the device. */
  readonly revokeDevice: (deviceId: string) => Effect.Effect<void>;
  /** The account's project grants now: every project for the owner. */
  readonly grants: (accountId: string, isOwner: boolean) => Effect.Effect<ReadonlySet<string>>;
  /**
   * Is `projectId` an existing project `accountId` may use, for `need` (Cloud 4: the grant's
   * permissions; `project.read` when omitted, which every grant holds)? The owner may do anything.
   */
  readonly isGranted: (accountId: string, isOwner: boolean, projectId: string, need?: ProjectPermission) => Effect.Effect<boolean>;
  /** The account's grants now, then again after each change of them. */
  readonly watchGrants: (accountId: string, isOwner: boolean) => Stream.Stream<ReadonlySet<string>>;
  /**
   * The account's grants now (`initial`), then each change of them. Subscribed before the first
   * read, so a change in between is never lost.
   */
  readonly grantsThenChanges: (
    accountId: string,
    isOwner: boolean,
  ) => Stream.Stream<{ readonly _tag: "initial"; readonly grants: ReadonlySet<string> } | { readonly _tag: "change"; readonly change: GrantChange }>;
  /**
   * The owner sets a non-owner account's grants: the database first, then every stream in a
   * removed project ends and the change is published (a change of a kept grant's permissions
   * too, with `changed` naming those projects; logged like a grant).
   */
  readonly setGrants: (
    accountId: string,
    projectIds: ReadonlyArray<string>,
    permissions?: ReadonlyArray<ProjectPermission>,
  ) => Effect.Effect<GrantChange & { readonly changed?: ReadonlyArray<string> }, NotFound>;
  /**
   * Announces grants already written by someone else's transaction (a pairing that adds projects
   * to an existing account): publishes `{ granted, removed: [] }`, nothing else. Never re-replaces.
   */
  readonly announceGranted: (accountId: string, projectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Every account's grant changes (Task 10: the owner's accounts view re-reads on each). */
  readonly allChanges: Stream.Stream<{ readonly accountId: string; readonly change: GrantChange }>;
}

export class RemoteAccessRegistry extends Context.Service<RemoteAccessRegistry, RemoteAccessRegistryShape>()(
  "aftermath/RemoteAccessRegistry",
) {}

interface Entry {
  readonly accountId: string;
  readonly projectId: GrantScope;
  readonly deviceId: string | undefined;
  readonly threadId: string | undefined;
  readonly interrupt: Effect.Effect<void>;
}

/** A grant change of one account. */
interface Published {
  readonly accountId: string;
  readonly change: GrantChange;
}

const ACCOUNT_WHAT = "account";

export const remoteAccessRegistryLayer = Layer.effect(
  RemoteAccessRegistry,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql);
    const entries = new Set<Entry>();
    const published = yield* PubSub.unbounded<Published>();

    const interruptWhere = (match: (e: Entry) => boolean) =>
      Effect.suspend(() => {
        const hit = [...entries].filter(match);
        for (const e of hit) entries.delete(e);
        return Effect.forEach(hit, (e) => e.interrupt, { concurrency: "unbounded", discard: true });
      });

    const register: RemoteAccessRegistryShape["register"] = (accountId, projectId, interrupt, deviceId, threadId) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const entry: Entry = { accountId, projectId, deviceId, threadId, interrupt };
          entries.add(entry);
          return entry;
        }),
        (entry) => Effect.sync(() => entries.delete(entry)),
      ).pipe(Effect.asVoid);

    const grants: RemoteAccessRegistryShape["grants"] = (accountId, isOwner) =>
      withSql(isOwner ? allProjectIds : grantsOf(accountId)).pipe(Effect.map((ids) => new Set(ids)));

    const isGranted: RemoteAccessRegistryShape["isGranted"] = (accountId, isOwner, projectId, need = "project.read") =>
      isOwner
        ? withSql(projectExists(projectId))
        : withSql(grantPermissionsOf(accountId, projectId)).pipe(Effect.map((permissions) => permissions.includes(need)));

    const forAccount = (accountId: string) => (p: Published) => p.accountId === accountId;

    const watchGrants: RemoteAccessRegistryShape["watchGrants"] = (accountId, isOwner) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribed before the first read: a change in between is never missed.
          const subscription = yield* PubSub.subscribe(published);
          const first = yield* grants(accountId, isOwner);
          return Stream.concat(
            Stream.succeed(first),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter(forAccount(accountId)),
              Stream.mapEffect(() => grants(accountId, isOwner)),
            ),
          );
        }),
      );

    const grantsThenChanges: RemoteAccessRegistryShape["grantsThenChanges"] = (accountId, isOwner) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(published);
          const first = yield* grants(accountId, isOwner);
          return Stream.concat(
            Stream.succeed({ _tag: "initial" as const, grants: first }),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter(forAccount(accountId)),
              Stream.map((p) => ({ _tag: "change" as const, change: p.change })),
            ),
          );
        }),
      );

    const setGrants: RemoteAccessRegistryShape["setGrants"] = (accountId, projectIds, permissions) =>
      Effect.gen(function* () {
        const account = yield* withSql(findRemoteAccount(accountId));
        if (account === undefined || account.isOwner) return yield* new NotFound({ what: ACCOUNT_WHAT, id: accountId });
        const { granted, removed, changed } = yield* withSql(replaceGrants(accountId, projectIds, permissions));
        const change: GrantChange = { granted, removed };
        // Database first (done), then every stream in a removed project ends, then the news.
        yield* Effect.forEach(removed, (projectId) => interruptWhere((e) => e.accountId === accountId && e.projectId === projectId), {
          discard: true,
        });
        // Permissions changed on kept projects only (a downgrade, say) is news too: the owner's
        // accounts view re-reads, and the account's own app hears `access-changed`.
        if (granted.length > 0 || removed.length > 0 || changed.length > 0) yield* PubSub.publish(published, { accountId, change });
        // The access log (Task 10): one row per project granted or ungranted, or whose grant now
        // allows something else (with what it allows).
        yield* Effect.forEach(granted, (projectId) => withSql(appendAudit("grant", accountId, null, { projectId })), { discard: true });
        yield* Effect.forEach(removed, (projectId) => withSql(appendAudit("ungrant", accountId, null, { projectId })), { discard: true });
        const now = permissions === undefined ? undefined : projectPart(permissions);
        yield* Effect.forEach(changed, (projectId) => withSql(appendAudit("grant", accountId, null, { projectId, permissions: now })), { discard: true });
        return { ...change, changed };
      });

    return {
      register,
      endThread: (threadId, starter) => interruptWhere((e) => e.threadId === threadId && e.accountId !== starter),
      endThreadFor: (threadId, accountId) => interruptWhere((e) => e.threadId === threadId && e.accountId === accountId),
      ungrant: (accountId, projectId) => interruptWhere((e) => e.accountId === accountId && e.projectId === projectId),
      revokeAccount: (accountId) => interruptWhere((e) => e.accountId === accountId),
      revokeDevice: (deviceId) => interruptWhere((e) => e.deviceId === deviceId),
      grants,
      isGranted,
      watchGrants,
      grantsThenChanges,
      setGrants,
      allChanges: Stream.fromPubSub(published),
      announceGranted: (accountId, projectIds) =>
        projectIds.length === 0 ? Effect.void : PubSub.publish(published, { accountId, change: { granted: [...projectIds], removed: [] } }).pipe(Effect.asVoid),
    } satisfies RemoteAccessRegistryShape;
  }),
);

export { APP_SCOPE };
