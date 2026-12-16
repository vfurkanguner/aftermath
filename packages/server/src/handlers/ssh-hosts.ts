import { SshHostRpcs } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import type { SshHostsService } from "../ssh/ssh-hosts-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** The SSH hosts service, as the handlers find it. */
export class SshHosts extends Context.Service<SshHosts, SshHostsService>()("aftermath/SshHosts") {}

/** SSH hosts (AFT-525): this Mac's own SSH setup, listed and connected (`host-only`). */
export const sshHostHandlersLayer = SshHostRpcs.toLayer(
  Effect.gen(function* () {
    const ssh = yield* SshHosts;
    return {
      WatchSshHosts: () => ssh.watch.pipe(dbBoundaryStream("WatchSshHosts")),
      ConnectSshHost: ({ alias }) => ssh.connect(alias).pipe(dbBoundary("ConnectSshHost")),
    };
  }),
);
