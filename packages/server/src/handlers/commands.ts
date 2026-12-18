import { homedir } from "node:os";
import { join } from "node:path";
import { buildCatalog, CommandsRpcs, NotFound } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { ChatService } from "../chat/chat-service.js";
import { diskCommands } from "../chat/composer-commands.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { dbBoundary } from "./chat.js";

/**
 * AFT-587: a chat's "/" menu. The commands its agent announced for the session, else what it would
 * load from disk (before its first turn), then Aftermath's fill-ins it has none of. `home`: a test seam.
 */
export const makeCommandsHandlers = (opts: { readonly home?: string } = {}) =>
  CommandsRpcs.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const chat = yield* ChatService;
      const home = () => opts.home ?? homedir();
      return {
        ListComposerCommands: ({ threadId }) =>
          Effect.gen(function* () {
            const thread = yield* Threads.get(threadId);
            if (Option.isNone(thread)) return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
            const announced = chat.announcedCommands(threadId);
            if (announced !== null) return { commands: buildCatalog(announced) };
            const project = yield* Projects.get(thread.value.projectId).pipe(Effect.orDie);
            const cwd = Option.isSome(project) ? project.value.path : null;
            const fromDisk =
              cwd === null
                ? []
                : yield* Effect.promise(() =>
                    diskCommands({ agent: thread.value.agent, cwd, claudeDir: join(home(), ".claude"), codexHome: null, home: home() }),
                  );
            return { commands: buildCatalog(fromDisk) };
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql), dbBoundary("ListComposerCommands")),
      };
    }),
  );
