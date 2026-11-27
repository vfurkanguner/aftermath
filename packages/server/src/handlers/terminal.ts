import { TerminalRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { TerminalService } from "../terminal/terminal-service.js";
import { dbBoundary } from "./chat.js";

/**
 * Terminal RPCs. Payloads (input) never reach a log line or an error. Only `OpenTerminal` reads
 * the database (`workdirFor`), so only it gets the `DbError` boundary; the other RPCs' contracts
 * have no `DbError` and their code never touches the database.
 */
export const terminalHandlersLayer = TerminalRpcs.toLayer(
  Effect.gen(function* () {
    const terminals = yield* TerminalService;
    return {
      OpenTerminal: ({ projectId, threadId, cols, rows }) =>
        terminals.open({ projectId, threadId, cols, rows }).pipe(dbBoundary("OpenTerminal")),
      AttachTerminal: ({ terminalId }) => terminals.attach(terminalId),
      WriteTerminal: ({ terminalId, data }) => terminals.write(terminalId, data),
      ResizeTerminal: ({ terminalId, cols, rows }) => terminals.resize(terminalId, cols, rows),
      CloseTerminal: ({ terminalId }) => terminals.close(terminalId),
      ListTerminals: () => terminals.list,
    };
  }),
);
