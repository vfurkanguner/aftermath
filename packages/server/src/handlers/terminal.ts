import { TerminalRpcs } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

const WIRED_LATER = "wired in Task 2";

/** Compile shim: Task 2 replaces every handler. */
export const terminalHandlersLayer = TerminalRpcs.toLayer({
  OpenTerminal: () => Effect.die(WIRED_LATER),
  AttachTerminal: () => Stream.die(WIRED_LATER),
  WriteTerminal: () => Effect.die(WIRED_LATER),
  ResizeTerminal: () => Effect.die(WIRED_LATER),
  CloseTerminal: () => Effect.die(WIRED_LATER),
  ListTerminals: () => Effect.die(WIRED_LATER),
});
