import { RemoteRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { RemoteService } from "../remote/remote-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/**
 * Remote access on the host (remote-access Task 4): host-only RPCs, served on the loopback app to
 * this Mac's own renderer and never on the LAN app (access table: Task 9).
 */
export const remoteHandlersLayer = RemoteRpcs.toLayer(
  Effect.gen(function* () {
    const remote = yield* RemoteService;
    return {
      SetRemoteAccess: ({ on }) => remote.setOn(on).pipe(dbBoundary("SetRemoteAccess")),
      WatchRemoteHost: () => remote.watch.pipe(dbBoundaryStream("WatchRemoteHost")),
      DismissRemoteNotice: () => remote.dismissNotice.pipe(dbBoundary("DismissRemoteNotice")),
    };
  }),
);
