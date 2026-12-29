import { OutsideAgentRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { OutsideAgents } from "../outside-agents/service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** Settings › Outside agents: this Mac's own window only (host-only in the access table). */
export const outsideAgentHandlersLayer = OutsideAgentRpcs.toLayer(
  Effect.gen(function* () {
    const outside = yield* OutsideAgents;
    return {
      WatchOutsideAgents: () => outside.watch.pipe(dbBoundaryStream("WatchOutsideAgents")),
      AnswerOutsideRequest: (p) => outside.answer(p).pipe(dbBoundary("AnswerOutsideRequest")),
      UpdateOutsideAgent: (p) => outside.update(p).pipe(dbBoundary("UpdateOutsideAgent")),
      DisconnectOutsideAgent: ({ id }) => outside.disconnect(id).pipe(dbBoundary("DisconnectOutsideAgent")),
    };
  }),
);
