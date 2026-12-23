import { SshHostRpcs } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import { TestReportCaps } from "../kanban/test-report-route.js";
import { LinkManager } from "../remote/link-manager.js";
import { PairingClient } from "../remote/pairing-client.js";
import type { SshHostsService } from "../ssh/ssh-hosts-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** The SSH hosts service, as the handlers find it. */
export class SshHosts extends Context.Service<SshHosts, SshHostsService>()("aftermath/SshHosts") {}

/** SSH hosts (AFT-525): this Mac's own SSH setup, listed and connected (`host-only`). */
export const sshHostHandlersLayer = SshHostRpcs.toLayer(
  Effect.gen(function* () {
    const ssh = yield* SshHosts;
    const client = yield* PairingClient;
    const links = yield* LinkManager;
    const reports = yield* TestReportCaps;
    return {
      WatchSshHosts: () => ssh.watch.pipe(dbBoundaryStream("WatchSshHosts")),
      ConnectSshHost: ({ alias }) => ssh.connect(alias).pipe(dbBoundary("ConnectSshHost")),
      // AFT-647: the host's machine is forgotten here as Machines' Forget does (ForgetHost).
      RemoveSshHost: ({ alias, stopServer }) =>
        ssh.remove(alias, stopServer).pipe(
          Effect.tap(({ machineId }) =>
            machineId === null
              ? Effect.void
              : links.forget(machineId).pipe(
                  Effect.andThen(client.forget(machineId)),
                  Effect.andThen(Effect.sync(() => reports.dropHostCopies(machineId))),
                ),
          ),
          Effect.map(({ stopped, detail }) => ({ stopped, detail })),
          dbBoundary("RemoveSshHost"),
        ),
    };
  }),
);
