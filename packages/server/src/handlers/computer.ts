import { ComputerRpcs, type ComputerUseState } from "@aftermath/contracts";
import { Effect, Queue, Stream } from "effect";
import { computerState, onComputerChange, revokeComputerApp } from "../computer/grants.js";

/** Computer use (card 2026-12-11): Settings' grants list with Revoke, and the latest audited actions. */
export const computerHandlersLayer = ComputerRpcs.toLayer(
  Effect.succeed({
    WatchComputerUse: () =>
      Stream.callback<ComputerUseState>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            Queue.offerUnsafe(queue, computerState());
            return onComputerChange((state) => Queue.offerUnsafe(queue, state));
          }),
          (off) => Effect.sync(off),
        ),
      ),
    RevokeComputerApp: ({ threadId, bundleId }) => Effect.sync(() => revokeComputerApp(threadId, bundleId)),
  }),
);
