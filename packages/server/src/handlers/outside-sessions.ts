import { OutsideSessionRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { OutsideSessionsService } from "../outside-sessions/service.js";
import { dbBoundary } from "./chat.js";

/** Agent import: the owner's (owner-remote in the access table). */
export const outsideSessionsHandlersLayer = OutsideSessionRpcs.toLayer(
  Effect.gen(function* () {
    const outside = yield* OutsideSessionsService;
    return {
      ListOutsideSessions: ({ projectId, fresh }) => outside.list(projectId, fresh).pipe(dbBoundary("ListOutsideSessions")),
      PreviewOutsideSession: ({ projectId, accountId, sessionId, source }) =>
        outside.preview(projectId, accountId, sessionId, source).pipe(dbBoundary("PreviewOutsideSession")),
      ImportOutsideSession: ({ projectId, accountId, sessionId, source }) =>
        outside.importSession(projectId, accountId, sessionId, source).pipe(dbBoundary("ImportOutsideSession")),
    };
  }),
);
