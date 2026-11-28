import { SettingsRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { notWired, notWiredStream } from "./not-wired.js";

/**
 * Phase 9 Task 0 stub: every settings RPC fails `DbError("not wired")`, so nothing can look like
 * it succeeded before the settings service and the notifier replace this layer.
 */
export const settingsHandlersLayer = SettingsRpcs.toLayer(
  Effect.succeed({
    WatchSettings: notWiredStream,
    UpdateSettings: notWired,
    ReportPresence: notWired,
    WatchShellEvents: notWiredStream,
    SendTestNotification: notWired,
  }),
);
