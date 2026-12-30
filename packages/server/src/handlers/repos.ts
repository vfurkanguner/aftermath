import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { NotGitRepo, RepoRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { ChatService } from "../chat/chat-service.js";
import * as Repos from "../project-repos/service.js";
import { currentRemote } from "../remote/caller.js";
import { reposUnder } from "../remote/find-repos.js";
import type { ThreadPullsShape } from "../thread-pulls/service.js";
import { WorktreeChatService } from "../worktree-chats/service.js";
import { dbBoundary } from "./chat.js";

/** Several repositories in one project: the owner's, on this Mac or a remote one. */
export const repoHandlersLayer = (pulls: ThreadPullsShape) =>
  RepoRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const chat = yield* ChatService;
    const worktreeChats = yield* WorktreeChatService;
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    /** As `AddProject`: a relative path would resolve against this server's own folder. */
    const absolute = (path: string) =>
      Effect.flatMap(currentRemote, (remote) => (remote !== undefined && !isAbsolute(path) ? Effect.fail(new NotGitRepo({ path })) : Effect.void));
    /** The change, then the list as it is now, and the same to every open window. */
    const changing = <A, E>(projectId: string, change: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      change.pipe(Effect.andThen(chat.workspaceChanged), Effect.andThen(Repos.read(projectId)), withSql);
    return {
      FindReposIn: ({ path }) =>
        absolute(path).pipe(
          Effect.andThen(Effect.tryPromise({ try: () => realpath(path), catch: () => new NotGitRepo({ path }) })),
          Effect.flatMap((real) => Effect.promise(async () => ({ path: real, repos: await reposUnder(real).catch(() => []) }))),
          Effect.filterOrFail((found) => found.repos.length > 0, () => new NotGitRepo({ path })),
          dbBoundary("FindReposIn"),
        ),
      CreateRepoProject: ({ name, paths }) =>
        Effect.forEach(paths, absolute, { discard: true }).pipe(
          Effect.andThen(Repos.create(name, paths)),
          Effect.tap(() => chat.workspaceChanged),
          withSql,
          dbBoundary("CreateRepoProject"),
        ),
      ReadProjectRepos: ({ projectId }) => Repos.read(projectId).pipe(withSql, dbBoundary("ReadProjectRepos")),
      AddProjectRepo: ({ projectId, path }) => absolute(path).pipe(Effect.andThen(changing(projectId, Repos.add(projectId, path))), dbBoundary("AddProjectRepo")),
      RemoveProjectRepo: ({ projectId, repoId }) => changing(projectId, Repos.remove(projectId, repoId)).pipe(dbBoundary("RemoveProjectRepo")),
      MoveProjectRepo: ({ projectId, repoId, path }) =>
        absolute(path).pipe(Effect.andThen(changing(projectId, Repos.move(projectId, repoId, path))), dbBoundary("MoveProjectRepo")),
      SetRepoMerging: ({ projectId, ...change }) => changing(projectId, Repos.setMerging(projectId, change)).pipe(dbBoundary("SetRepoMerging")),
      AddThreadRepo: ({ threadId, repoId }) => worktreeChats.addRepo(threadId, repoId).pipe(dbBoundary("AddThreadRepo")),
      PlanThreadPulls: ({ threadId }) => pulls.plan(threadId).pipe(dbBoundary("PlanThreadPulls")),
      OpenThreadPulls: ({ threadId, title }) => pulls.open(threadId, title).pipe(dbBoundary("OpenThreadPulls")),
      MergeThreadPulls: ({ threadId }) => pulls.merge(threadId).pipe(dbBoundary("MergeThreadPulls")),
      FixThreadPull: ({ threadId, repoId }) => pulls.fix(threadId, repoId).pipe(dbBoundary("FixThreadPull")),
      PushThreadPull: ({ threadId, repoId }) => pulls.push(threadId, repoId).pipe(dbBoundary("PushThreadPull")),
      TakeBackThreadPull: ({ threadId, repoId }) => pulls.takeBack(threadId, repoId).pipe(dbBoundary("TakeBackThreadPull")),
    };
  }),
);
