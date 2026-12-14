import { ComputerRpcs, type ComputerUseState } from "@aftermath/contracts";
import { Effect, Queue, Stream } from "effect";
import { computerState, onComputerChange, revokeComputerApp } from "../computer/grants.js";
import { type ComputerHelper, stopComputerApp } from "../computer/helper.js";

/** The permissions requests run under this key (never a chat's: Stop of a chat does not touch them). */
const SETTINGS_KEY = "\u0000settings";

/**
 * Computer use (card 2026-12-11): Settings' grants list with Revoke, the latest audited actions, and
 * the computer-use app's macOS permissions (asked for that app, never for Aftermath: decision 2026-12-12).
 */
export const computerHandlersLayer = (helper: ComputerHelper) =>
  ComputerRpcs.toLayer(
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
      // Revoke ends at once: the grant, and any action on that app still running.
      RevokeComputerApp: ({ threadId, bundleId }) =>
        Effect.sync(() => {
          revokeComputerApp(threadId, bundleId);
          stopComputerApp(threadId, bundleId);
        }),
      ComputerPermissions: ({ ask }) =>
        Effect.promise(async () => {
          const answer = await helper.run(SETTINGS_KEY, { op: ask ? "request-permissions" : "permissions" });
          return answer.ok
            ? { available: true, screenRecording: answer["screenRecording"] === true, accessibility: answer["accessibility"] === true }
            : { available: false, screenRecording: false, accessibility: false };
        }),
    }),
  );
