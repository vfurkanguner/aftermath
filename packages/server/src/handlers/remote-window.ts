import { NotFound, RemoteWindowRpcs } from "@aftermath/contracts";
import { Effect, Option, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { TestReportCaps } from "../kanban/test-report-route.js";
import { LinkManager } from "../remote/link-manager.js";
import { copyHostReport } from "../remote/report-copy.js";
import { PairingClient } from "../remote/pairing-client.js";
import { WindowHost } from "../remote/window-scope.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";
import { getLayoutFor, saveLayoutFor } from "./dock.js";

/*
 * A host's window, on this Mac's own server (`/remote/<hostId>/local`, its window token): the link
 * to that host and the window's layout, kept here. The host is the path's (`WindowHost`, provided
 * by the proxy route); a call without one is refused, never served as this Mac's own window.
 */

const NO_WINDOW = new NotFound({ what: "window", id: "" });
const windowHost = Effect.serviceOption(WindowHost).pipe(
  Effect.flatMap((o) => (Option.isSome(o) ? Effect.succeed(o.value.hostId) : Effect.fail(NO_WINDOW))),
);

export const remoteWindowHandlersLayer = RemoteWindowRpcs.toLayer(
  Effect.gen(function* () {
    const links = yield* LinkManager;
    const pairing = yield* PairingClient;
    const reports = yield* TestReportCaps;
    /** Hosts with a report copy in flight on this server (one at a time per host). */
    const copying = new Set<string>();
    const sql = yield* SqlClient.SqlClient;
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      WatchLink: () => Stream.unwrap(Effect.map(windowHost, (hostId) => links.watch(hostId))).pipe(dbBoundaryStream("WatchLink")),
      ForgetWindowHost: () =>
        windowHost.pipe(
          // Fix round 1 (M6): the host's report copies go with it.
          Effect.flatMap((hostId) => links.forget(hostId).pipe(Effect.andThen(pairing.forget(hostId)), Effect.andThen(Effect.sync(() => reports.dropHostCopies(hostId))))),
          dbBoundary("ForgetWindowHost"),
        ),
      GetWindowLayout: () => windowHost.pipe(Effect.flatMap(getLayoutFor), withSql, dbBoundary("GetWindowLayout")),
      // Task 12: the host's report, copied here and opened from this Mac's own sandboxed route.
      OpenHostTestReport: ({ path }) => windowHost.pipe(Effect.flatMap((hostId) => copyHostReport(links.existing(hostId), path, reports, copying))),
      SaveWindowLayout: ({ layout }) =>
        windowHost.pipe(
          Effect.flatMap((hostId) => saveLayoutFor(hostId, layout)),
          withSql,
          dbBoundary("SaveWindowLayout"),
        ),
    };
  }),
);
