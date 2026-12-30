import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { type Context, Effect, Option, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import { accountNamed } from "../accounts/named-account.js";
import type { AuthServiceShape } from "../auth/auth-service.js";
import type { Sealer } from "../auth/sealed.js";
import type { AutomationsShape } from "../automations/service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import type { ControlClient } from "../cloud-host/control-client.js";
import { repoIdentity } from "../git/move.js";
import { cloneRepo } from "../remote/clone-repo.js";
import type { X25519KeyPair } from "../remote/noise.js";
import type { SchedulerShape } from "../scheduled/scheduler.js";
import type { ThreadMoveShape } from "../thread-move/service.js";
import { agentSignedIn, findProject } from "../thread-move/target.js";
import type { Repo } from "./cover-data.js";
import { type CoverHost, makeCoverHost } from "./cover-host.js";
import { type CoverMac, makeCoverMac } from "./cover-mac.js";
import type { BotsShape } from "./service.js";

/** Bots that go on in the cloud (`cover-mac.ts`, `cover-host.ts`), with the server's own services. */

/** A project that could not be got is tried again after this. */
const CLONE_AGAIN_MS = 10 * 60_000;

interface Shared {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly now: () => number;
  readonly sealer: Sealer | undefined;
  readonly chat: ChatServiceShape;
  readonly accounts: AccountServiceShape;
  readonly bots: BotsShape;
  readonly scheduler: SchedulerShape;
  readonly log: (line: string) => Effect.Effect<void>;
}

export const coverMac = (p: Shared & { readonly auth: AuthServiceShape; readonly wake: (hostId: string) => Effect.Effect<unknown, unknown>; readonly move: ThreadMoveShape; readonly everyMs?: number | undefined }): Effect.Effect<CoverMac> =>
  makeCoverMac({
    ...p,
    request: p.auth.coverRequest,
    addTurn: p.chat.addTurn,
    tick: p.scheduler.tick,
    repoOf: (path) => repoIdentity(path).pipe(Effect.orElseSucceed(() => null)),
    accountName: (agent, accountId) =>
      Effect.gen(function* () {
        const fallback = yield* accountNamed(p.accounts, agent, null);
        if (fallback.id === accountId) return null;
        return (yield* p.accounts.list()).find((a) => a.id === accountId)?.name ?? null;
      }).pipe(Effect.catchCause(() => Effect.succeed(null))),
    wake: (hostId) => p.wake(hostId).pipe(Effect.catchCause(() => Effect.void)),
    bring: (hostId, threadId) =>
      p.move.continueHere(hostId, threadId).pipe(
        Effect.map((m) => m.moveId),
        Effect.catchCause(() => Effect.succeed(null)),
      ),
  });

export const coverHost = (
  p: Shared & {
    readonly hostId: string;
    readonly noise: () => X25519KeyPair | undefined;
    readonly control: () => ControlClient | undefined;
    readonly sources: AutomationsShape["sources"];
    readonly refresh: (projectId: string) => Effect.Effect<unknown>;
  },
): Effect.Effect<CoverHost> => {
  const failed = new Map<string, number>();
  const withDb = Effect.provideContext(p.db);
  const project = (repo: Repo) =>
    Effect.gen(function* () {
      const want = { ...repo, rootCommits: [...repo.rootCommits] } as Parameters<typeof findProject>[0];
      const had = yield* findProject(want).pipe(withDb);
      if (Option.isSome(had)) return had.value;
      const url = repo.originUrl;
      if (url === null || p.now() - (failed.get(url) ?? Number.NEGATIVE_INFINITY) < CLONE_AGAIN_MS) return null;
      failed.set(url, p.now());
      const made = yield* Effect.tryPromise(() => cloneRepo(url, { home: homedir() }));
      // The same history, or it is another repository.
      const same = yield* repoIdentity(made.path).pipe(Effect.map((id) => id.rootCommits.some((c) => repo.rootCommits.includes(c))));
      if (!same) {
        yield* Effect.promise(() => rm(made.path, { recursive: true, force: true }));
        return null;
      }
      const added = yield* p.chat.addProject(made.path);
      failed.delete(url);
      return { id: added.id, path: added.path };
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
  return makeCoverHost({
    ...p,
    me: () => {
      const noise = p.noise();
      return noise === undefined ? undefined : { hostId: p.hostId, noise };
    },
    request: (method, path, body) => Effect.promise(() => p.control()?.request(method, `/cover${path}`, body) ?? Promise.resolve(undefined)),
    project,
    account: (agent, name) =>
      Effect.gen(function* () {
        if (!(yield* agentSignedIn(p.accounts, agent, name))) return null;
        return (yield* accountNamed(p.accounts, agent, name)).id;
      }).pipe(Effect.catchCause(() => Effect.succeed(null))),
    github: (projectId) => p.sources(projectId).pipe(Effect.map((s) => s.repo !== null), Effect.orElseSucceed(() => false)),
    refresh: (projectId) => p.refresh(projectId).pipe(Effect.timeout("90 seconds"), Effect.ignore),
  });
};

export const startCoverMac = (mac: CoverMac): Effect.Effect<void, never, Scope.Scope> => Effect.addFinalizer(() => mac.leave).pipe(Effect.andThen(mac.start));
