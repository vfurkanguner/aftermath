import { NotFound } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Projects from "./db/projects.js";
import * as Threads from "./db/threads.js";

/**
 * The one seam that decides where a project or thread works and what its diff is measured
 * against. Phase 6 changes this file (a thread's worktree path, a branch-point base); nothing
 * else computes a cwd or a base.
 */

/** Today the project's path. A `threadId` is only checked to belong to the project. */
export const workdirFor = (projectId: string, threadId?: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.get(projectId);
    if (Option.isNone(project)) {
      return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
    }
    if (threadId !== undefined) {
      const thread = yield* Threads.get(threadId);
      if (Option.isNone(thread) || thread.value.projectId !== projectId) {
        return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
      }
    }
    return { projectId, path: project.value.path };
  });

/** Today always HEAD of the project's checkout. Task 3 resolves the base to a sha. */
export const diffBaseFor = (threadId: string) =>
  Effect.gen(function* () {
    const thread = yield* Threads.get(threadId);
    if (Option.isNone(thread)) {
      return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
    }
    const { path } = yield* workdirFor(thread.value.projectId, threadId);
    return { workdir: path, base: { kind: "head" as const } };
  });
