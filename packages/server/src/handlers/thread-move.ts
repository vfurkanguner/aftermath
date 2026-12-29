import { ThreadMoveRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { ThreadMoveService } from "../thread-move/service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** Thread move (spec 2026-12-07): this machine's own moves (`HOST_ONLY`): push one, watch, cancel. */
export const threadMoveHandlersLayer = ThreadMoveRpcs.toLayer(
  Effect.gen(function* () {
    const moves = yield* ThreadMoveService;
    return {
      MoveThreadTo: ({ threadId, hostId, start, running, home }) => moves.moveTo(threadId, hostId, { ...(start === undefined ? {} : { start }), ...(running === undefined ? {} : { running }), ...(home === undefined ? {} : { home }) }).pipe(dbBoundary("MoveThreadTo")),
      MessageMovedThread: ({ threadId, text, attachmentIds, sendAt, key }) => moves.message(threadId, text, { attachmentIds: attachmentIds ?? [], ...(sendAt === undefined ? {} : { sendAt }), ...(key === undefined ? {} : { key }) }).pipe(dbBoundary("MessageMovedThread")),
      StopMovedThread: ({ threadId }) => moves.stop(threadId).pipe(dbBoundary("StopMovedThread")),
      AnswerMovedThread: ({ threadId, ...answer }) => moves.answer(threadId, answer).pipe(dbBoundary("AnswerMovedThread")),
      BringThreadBack: ({ threadId }) => moves.bringBack(threadId).pipe(dbBoundary("BringThreadBack")),
      WatchThreadMoves: () => moves.watch.pipe(dbBoundaryStream("WatchThreadMoves")),
      CancelThreadMove: ({ moveId }) => moves.cancel(moveId).pipe(dbBoundary("CancelThreadMove")),
      StartAgentSignIn: ({ hostId, agent, ...of }) => moves.startSignIn(hostId, agent, of).pipe(dbBoundary("StartAgentSignIn")),
      GetAgentSignIn: ({ hostId, signInId }) => moves.getSignIn(hostId, signInId).pipe(dbBoundary("GetAgentSignIn")),
      SendAgentSignInCode: ({ hostId, signInId, code }) => moves.sendSignInCode(hostId, signInId, code).pipe(dbBoundary("SendAgentSignInCode")),
      OpenThreadPort: ({ threadId, port }) => moves.openPort(threadId, port).pipe(dbBoundary("OpenThreadPort")),
      GetHostAgentSignIns: ({ hostId }) => moves.agentSignIns(hostId).pipe(dbBoundary("GetHostAgentSignIns")),
      GetHostGithub: ({ hostId }) => moves.github(hostId, "get").pipe(dbBoundary("GetHostGithub")),
      ConnectHostGithub: ({ hostId }) => moves.github(hostId, "connect").pipe(dbBoundary("ConnectHostGithub")),
      DisconnectHostGithub: ({ hostId }) => moves.github(hostId, "disconnect").pipe(dbBoundary("DisconnectHostGithub")),
    };
  }),
);
