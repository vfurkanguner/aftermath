import { SettingsRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { dbBoundary, dbBoundaryStream } from "../handlers/chat.js";
import { SettingsService } from "../settings/settings-service.js";
import { Notifier } from "./notifier.js";
import { Presence } from "./presence.js";

/**
 * The settings RPCs (phase 9). Task 5 composes this layer in `http.ts` in place of the Task 0
 * stub, and wires `Presence.drop` to the RPC server's disconnect. Payloads are never logged.
 */
export const notifyHandlersLayer = SettingsRpcs.toLayer(
  Effect.gen(function* () {
    const settings = yield* SettingsService;
    const presence = yield* Presence;
    const notifier = yield* Notifier;
    return {
      WatchSettings: () => settings.changes.pipe(dbBoundaryStream("WatchSettings")),
      UpdateSettings: (patch) => settings.update(patch).pipe(dbBoundary("UpdateSettings")),
      ReportPresence: ({ visibleThreadIds }, { client }) =>
        presence.report(client.id, visibleThreadIds).pipe(dbBoundary("ReportPresence")),
      WatchShellEvents: () => notifier.shellEvents.pipe(dbBoundaryStream("WatchShellEvents")),
      SendTestNotification: () => notifier.sendTest.pipe(dbBoundary("SendTestNotification")),
    };
  }),
);
