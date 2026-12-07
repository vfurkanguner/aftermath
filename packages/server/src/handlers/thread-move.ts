import { ThreadMoveRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { ThreadMoveService } from "../thread-move/service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** Thread move (spec 2026-12-07): this machine's own moves (`HOST_ONLY`): push one, watch, cancel. */
export const threadMoveHandlersLayer = ThreadMoveRpcs.toLayer(
  Effect.gen(function* () {
    const moves = yield* ThreadMoveService;
    return {
      MoveThreadTo: ({ threadId, hostId }) => moves.moveTo(threadId, hostId).pipe(dbBoundary("MoveThreadTo")),
      WatchThreadMoves: () => moves.watch.pipe(dbBoundaryStream("WatchThreadMoves")),
      CancelThreadMove: ({ moveId }) => moves.cancel(moveId).pipe(dbBoundary("CancelThreadMove")),
    };
  }),
);
