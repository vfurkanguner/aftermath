import { DockRpcs } from "@aftermath/contracts";
import { Effect } from "effect";

/** Compile shim: Task 2 replaces every handler. */
export const dockHandlersLayer = DockRpcs.toLayer(
  Effect.succeed({
    GetLayout: () => Effect.die("dock RPCs are wired in Task 2"),
    SaveLayout: () => Effect.die("dock RPCs are wired in Task 2"),
    GetProjectHead: () => Effect.die("dock RPCs are wired in Task 2"),
  }),
);
