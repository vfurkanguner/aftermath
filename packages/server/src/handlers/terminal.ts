import { NotFound, OwnerOnlySetting, type TerminalEvent, type TerminalHoldEvent, TerminalRpcs } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { currentActor } from "../remote/caller.js";
import { TerminalService } from "../terminal/terminal-service.js";
import type { ThreadMoveShape } from "../thread-move/service.js";
import { dbBoundary, dbBoundaryStream, isRemoteNonOwner } from "./chat.js";

/**
 * Terminal RPCs. Payloads (input) never reach a log line or an error. `OpenTerminal` reads the
 * database (`workdirFor`); it and the attach stream get the `DbError` boundary, so a defect ends
 * them with a typed error. The other RPCs never touch the database.
 */
export interface TerminalsAway {
  /** A thread's own project, for a call that names only the thread. */
  readonly projectOf: (threadId: string) => Effect.Effect<string, NotFound>;
  /** A terminal of another machine (`ThreadMoveShape.terminalThere`); null: one of this machine's. */
  readonly there: ThreadMoveShape["terminalThere"];
}

export const makeTerminalHandlers = (away: TerminalsAway) => TerminalRpcs.toLayer(
  Effect.gen(function* () {
    const terminals = yield* TerminalService;
    /** Fails for a remote non-owner: every terminal is the owner's shell. */
    const ownerOnly = (terminalId: string): Effect.Effect<void, OwnerOnlySetting> =>
      Effect.flatMap(isRemoteNonOwner, (nonOwner) => (nonOwner ? Effect.fail(new OwnerOnlySetting({ terminalId })) : Effect.void));
    return {
      // Attribution (remote-access Task 11): a paired account's terminal carries its actor.
      // Task 5b fix round 5 + remote final wave I3 (owner rulings): a shell is unsandboxed and runs
      // as the owner, with the owner's scrollback (which can hold secrets). A remote non-owner opens
      // none, types into none, and attaches to, holds, resizes or closes none; it lists none either
      // (the `terminals` filter). The project guard runs first, so an ungranted or missing id still
      // answers `NotFound` like any other.
      OpenTerminal: ({ projectId, threadId, cols, rows }) =>
        Effect.all([currentActor, isRemoteNonOwner]).pipe(
          Effect.flatMap(([actor, nonOwner]) =>
            (nonOwner ? Effect.fail(new OwnerOnlySetting(projectId === undefined ? {} : { projectId })) : Effect.void).pipe(
              Effect.andThen(projectId === undefined ? (threadId === undefined ? Effect.fail(new NotFound({ what: "project", id: "" })) : away.projectOf(threadId)) : Effect.succeed(projectId)),
              Effect.flatMap((of) => terminals.open({ projectId: of, threadId, cols, rows, actor })),
            ),
          ),
          dbBoundary("OpenTerminal"),
        ),
      AttachTerminal: ({ terminalId }) =>
        Stream.unwrap(Effect.map(ownerOnly(terminalId), () => away.there<TerminalEvent>("AttachTerminal", terminalId) ?? terminals.attach(terminalId))).pipe(dbBoundaryStream("AttachTerminal")),
      HoldTerminal: ({ terminalId }) =>
        Stream.unwrap(Effect.map(ownerOnly(terminalId), () => away.there<TerminalHoldEvent>("HoldTerminal", terminalId) ?? terminals.hold(terminalId))).pipe(dbBoundaryStream("HoldTerminal")),
      WriteTerminal: ({ terminalId, data, seq }) => ownerOnly(terminalId).pipe(Effect.andThen(terminals.write(terminalId, data, seq))),
      ResizeTerminal: ({ terminalId, cols, rows }) => ownerOnly(terminalId).pipe(Effect.andThen(terminals.resize(terminalId, cols, rows))),
      CloseTerminal: ({ terminalId }) => ownerOnly(terminalId).pipe(Effect.andThen(terminals.close(terminalId))),
      ListTerminals: () => terminals.list,
    };
  }),
);
