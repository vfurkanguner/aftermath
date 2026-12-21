import { CommandsRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { ChatService } from "../chat/chat-service.js";
import { dbBoundary } from "./chat.js";

/**
 * AFT-587: a chat's "/" menu. The service builds it: the agent's own commands (announced, else read
 * from the thread's workdir and account folder), then the fill-ins that can run and it lacks.
 */
export const makeCommandsHandlers = () =>
  CommandsRpcs.toLayer(
    Effect.gen(function* () {
      const chat = yield* ChatService;
      return {
        ListComposerCommands: ({ threadId }) =>
          chat.composerCommands(threadId).pipe(
            Effect.map((commands) => ({ commands })),
            dbBoundary("ListComposerCommands"),
          ),
      };
    }),
  );
