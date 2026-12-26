import { OWNER_VIEWER, SettingsRpcs, type Viewer } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { projectsOfCards, hiddenFrom, projectsOfThreads } from "../db/remote-grants.js";
import { dbBoundary, dbBoundaryStream } from "../handlers/chat.js";
import { currentRemote } from "../remote/caller.js";
import { SettingsService } from "../settings/settings-service.js";
import { Notifier } from "./notifier.js";
import { Presence, sameViewers, viewersOf } from "./presence.js";

/** Who the current request reports presence as (Cloud 4b): the host owner, or the paired account. */
export const currentViewer: Effect.Effect<Viewer> = Effect.map(currentRemote, (remote) =>
  remote === undefined || remote.isOwner ? OWNER_VIEWER : { accountId: remote.accountId, name: remote.name, isOwner: false },
);

/**
 * The settings RPCs (phase 9). Task 5 composes this layer in `http.ts` in place of the Task 0
 * stub, and wires `Presence.drop` to the RPC server's disconnect. Payloads are never logged.
 */
export const notifyHandlersLayer = SettingsRpcs.toLayer(
  Effect.gen(function* () {
    const settings = yield* SettingsService;
    const presence = yield* Presence;
    const notifier = yield* Notifier;
    const db = yield* Effect.context<SqlClient.SqlClient>();

    /** One project's viewers now: the held reports narrowed by the host's own rows. */
    const viewersNow = (projectId: string, person: string | undefined) =>
      Effect.gen(function* () {
        const entries = presence.snapshot();
        const threadIds = new Set<string>();
        const cardIds = new Set<string>();
        for (const e of entries) {
          for (const id of e.threadIds) threadIds.add(id);
          for (const id of e.cardIds) cardIds.add(id);
        }
        const threadProject = yield* projectsOfThreads([...threadIds]);
        // A thread not shared with this person is not theirs to hear of, nor who is in it.
        if (person !== undefined) for (const id of yield* hiddenFrom(person, [...threadIds])) threadProject.delete(id);
        const cardProject = yield* projectsOfCards([...cardIds]);
        return viewersOf(projectId, entries, threadProject, cardProject);
      }).pipe(Effect.provideContext(db));

    return {
      WatchSettings: () => settings.changes.pipe(dbBoundaryStream("WatchSettings")),
      UpdateSettings: (patch) => settings.update(patch).pipe(dbBoundary("UpdateSettings")),
      // The access filter ("presence") has already narrowed a person's ids to granted projects.
      ReportPresence: ({ visibleThreadIds, visibleCardIds, visibleBoardProjectIds }, { client }) =>
        currentViewer.pipe(
          Effect.flatMap((viewer) =>
            presence.report(client.id, { threadIds: visibleThreadIds, cardIds: visibleCardIds, boardProjectIds: visibleBoardProjectIds }, viewer),
          ),
          dbBoundary("ReportPresence"),
        ),
      // Access class `project`: the guard admitted the caller to `projectId`; only its rows count.
      WatchViewers: ({ projectId }) =>
        Stream.unwrap(Effect.map(currentRemote, (remote) => presence.ticks.pipe(Stream.mapEffect(() => viewersNow(projectId, remote === undefined || remote.isOwner ? undefined : remote.accountId))))).pipe(
          Stream.changesWith(sameViewers),
          dbBoundaryStream("WatchViewers"),
        ),
      WatchShellEvents: () => notifier.shellEvents.pipe(dbBoundaryStream("WatchShellEvents")),
      WatchRemoteNotifications: () => notifier.remoteNotifications.pipe(dbBoundaryStream("WatchRemoteNotifications")),
      SendTestNotification: () => notifier.sendTest.pipe(dbBoundary("SendTestNotification")),
      InstallReleaseUpdate: () => settings.installRelease().pipe(dbBoundary("InstallReleaseUpdate")),
      CheckReleaseUpdate: () => settings.checkRelease().pipe(dbBoundary("CheckReleaseUpdate")),
    };
  }),
);
