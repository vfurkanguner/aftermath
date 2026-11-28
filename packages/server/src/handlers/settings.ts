import { DbError, SettingsRpcs } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/** Fixed text: the settings RPCs exist in the contract before the settings service is built. */
const NOT_WIRED = "not wired";
const notWired = Effect.fail(new DbError({ message: NOT_WIRED }));

/**
 * Phase 9 Task 0 stub: every settings RPC fails `DbError("not wired")`, so nothing can look like
 * it succeeded before the settings service and the notifier replace this layer.
 */
export const settingsHandlersLayer = SettingsRpcs.toLayer(
  Effect.succeed({
    WatchSettings: () => Stream.fail(new DbError({ message: NOT_WIRED })),
    UpdateSettings: () => notWired,
    ReportPresence: () => notWired,
    WatchShellEvents: () => Stream.fail(new DbError({ message: NOT_WIRED })),
    SendTestNotification: () => notWired,
  }),
);
