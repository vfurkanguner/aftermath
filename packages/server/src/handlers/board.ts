import { BoardRpcs } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/** Compile shim: Task 4 replaces every handler with the board service. */
const NOT_WIRED = "wired in Task 4";

export const boardHandlersLayer = BoardRpcs.toLayer({
  WatchBoard: () => Stream.die(NOT_WIRED),
  CreateCard: () => Effect.die(NOT_WIRED),
  GetCard: () => Effect.die(NOT_WIRED),
  UpdateCard: () => Effect.die(NOT_WIRED),
  MoveCard: () => Effect.die(NOT_WIRED),
  UndoStart: () => Effect.die(NOT_WIRED),
  ResumeCard: () => Effect.die(NOT_WIRED),
  StopCard: () => Effect.die(NOT_WIRED),
  AddCardImage: () => Effect.die(NOT_WIRED),
  RemoveCardImage: () => Effect.die(NOT_WIRED),
  RemoveWorktree: () => Effect.die(NOT_WIRED),
  RecreateWorktree: () => Effect.die(NOT_WIRED),
  DeleteCard: () => Effect.die(NOT_WIRED),
  GetBoardSettings: () => Effect.die(NOT_WIRED),
  SetBoardSettings: () => Effect.die(NOT_WIRED),
});
