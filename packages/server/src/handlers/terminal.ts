import { TerminalRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { currentActor } from "../remote/caller.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/**
 * Terminal RPCs. Payloads (input) never reach a log line or an error. `OpenTerminal` reads the
 * database (`workdirFor`); it and the attach stream get the `DbError` boundary, so a defect ends
 * them with a typed error. The other RPCs never touch the database.
 */
export const terminalHandlersLayer = TerminalRpcs.toLayer(
  Effect.gen(function* () {
    const terminals = yield* TerminalService;
    return {
      // Attribution (remote-access Task 11): a paired account's terminal carries its actor.
      OpenTerminal: ({ projectId, threadId, cols, rows }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => terminals.open({ projectId, threadId, cols, rows, actor })),
          dbBoundary("OpenTerminal"),
        ),
      AttachTerminal: ({ terminalId }) =>
        terminals.attach(terminalId).pipe(dbBoundaryStream("AttachTerminal")),
      HoldTerminal: ({ terminalId }) =>
        terminals.hold(terminalId).pipe(dbBoundaryStream("HoldTerminal")),
      WriteTerminal: ({ terminalId, data, seq }) => terminals.write(terminalId, data, seq),
      ResizeTerminal: ({ terminalId, cols, rows }) => terminals.resize(terminalId, cols, rows),
      CloseTerminal: ({ terminalId }) => terminals.close(terminalId),
      ListTerminals: () => terminals.list,
    };
  }),
);
