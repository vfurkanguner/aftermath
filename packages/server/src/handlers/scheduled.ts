import { ScheduledRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { Scheduler } from "../scheduled/scheduler.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** Scheduled tasks: the owner's only (owner-remote in the access table); no agent tool reaches them. */
export const scheduledHandlersLayer = ScheduledRpcs.toLayer(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler;
    return {
      ListScheduledTasks: ({ projectId }) => scheduler.list(projectId).pipe(dbBoundary("ListScheduledTasks")),
      WatchScheduledTasks: ({ projectId }) => scheduler.watch(projectId).pipe(dbBoundaryStream("WatchScheduledTasks")),
      SaveScheduledTask: ({ task }) => scheduler.save(task).pipe(dbBoundary("SaveScheduledTask")),
      DeleteScheduledTask: ({ taskId }) => scheduler.remove(taskId).pipe(dbBoundary("DeleteScheduledTask")),
      SetScheduledTaskEnabled: ({ taskId, enabled }) => scheduler.setEnabled(taskId, enabled).pipe(dbBoundary("SetScheduledTaskEnabled")),
      RunScheduledTaskNow: ({ taskId }) => scheduler.runNow(taskId).pipe(dbBoundary("RunScheduledTaskNow")),
      CreateLoop: ({ threadId, text, timezone }) => scheduler.createLoop(threadId, text, timezone).pipe(dbBoundary("CreateLoop")),
      ListScheduledTaskRuns: ({ taskId, limit }) => scheduler.runs(taskId, limit ?? 50).pipe(dbBoundary("ListScheduledTaskRuns")),
    };
  }),
);
