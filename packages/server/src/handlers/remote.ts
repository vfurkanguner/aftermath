import { contractVersionText, RemoteRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { TestReportCaps } from "../kanban/test-report-route.js";
import { LinkManager } from "../remote/link-manager.js";
import { PairingClient } from "../remote/pairing-client.js";
import { RemoteService } from "../remote/remote-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/**
 * Remote access (remote-access Tasks 4–5): the host's RPCs (remote access, the pairing window and
 * the owner's decision) and the client's own pairing RPCs. All are `host-only` in the access table:
 * served to this Mac's own renderer, never to a remote caller; `GetHostRoutes` alone is `open`.
 */
export const remoteHandlersLayer = RemoteRpcs.toLayer(
  Effect.gen(function* () {
    const remote = yield* RemoteService;
    const client = yield* PairingClient;
    const links = yield* LinkManager;
    const reports = yield* TestReportCaps;
    return {
      SetRemoteAccess: ({ on }) => remote.setOn(on).pipe(dbBoundary("SetRemoteAccess")),
      // Tailscale spec: the owner's reach (host-only), and the tailnet routes any signed device may learn.
      SetRemoteReach: ({ reach, sameUserCheck }) => remote.setReach(reach, sameUserCheck).pipe(dbBoundary("SetRemoteReach")),
      GetHostRoutes: () => remote.hostRoutes.pipe(dbBoundary("GetHostRoutes")),
      // iPhone spec §3: the phone re-checks the contract major over the signed channel.
      GetHostInfo: () =>
        remote.hostName.pipe(
          Effect.map((hostName) => ({ contract: contractVersionText(), hostName })),
          dbBoundary("GetHostInfo"),
        ),
      WatchRemoteHost: () => remote.watch.pipe(dbBoundaryStream("WatchRemoteHost")),
      DismissRemoteNotice: () => remote.dismissNotice.pipe(dbBoundary("DismissRemoteNotice")),
      OpenPairingWindow: ({ phone }) => remote.openPairing(phone).pipe(dbBoundary("OpenPairingWindow")),
      ClosePairingWindow: () => remote.closePairing.pipe(dbBoundary("ClosePairingWindow")),
      DecidePairing: ({ requestId, decision, grants, sameAs }) =>
        remote.decidePairing(requestId, decision, grants, sameAs).pipe(dbBoundary("DecidePairing")),
      WatchDiscoveredHosts: () => client.discovered.pipe(dbBoundaryStream("WatchDiscoveredHosts")),
      WatchLocalNetwork: () => client.localNetwork.pipe(dbBoundaryStream("WatchLocalNetwork")),
      StartPairing: ({ address, port }) => client.start(address, port).pipe(dbBoundaryStream("StartPairing")),
      RejectCode: ({ pairingId }) => client.rejectCode(pairingId).pipe(dbBoundary("RejectCode")),
      ConfirmCode: ({ pairingId }) => client.confirmCode(pairingId).pipe(dbBoundary("ConfirmCode")),
      ListPairedHosts: () => client.list.pipe(dbBoundary("ListPairedHosts")),
      // Task 12 fix round 1 (M6): the host's report copies go with it.
      ForgetHost: ({ hostId }) =>
        links.forget(hostId).pipe(
          Effect.andThen(client.forget(hostId)),
          Effect.andThen(Effect.sync(() => reports.dropHostCopies(hostId))),
          dbBoundary("ForgetHost"),
        ),
      WatchRemoteLink: ({ hostId }) => links.watch(hostId).pipe(dbBoundaryStream("WatchRemoteLink")),
      // Task 10: the owner's accounts view, revocation, identity reset, the access log.
      WatchRemoteAccounts: () => remote.watchAccounts.pipe(dbBoundaryStream("WatchRemoteAccounts")),
      RevokeDevice: ({ deviceId }) => remote.revokeDevice(deviceId).pipe(dbBoundary("RevokeDevice")),
      RevokeAccount: ({ accountId }) => remote.revokeAccount(accountId).pipe(dbBoundary("RevokeAccount")),
      ResetIdentity: () => remote.resetIdentity.pipe(dbBoundary("ResetIdentity")),
      ListRemoteAudit: ({ limit }) => remote.listAudit(limit).pipe(dbBoundary("ListRemoteAudit")),
    };
  }),
);
