import { lookup } from "node:dns/promises";
import type { DiscoveredHost } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { browse, type DiscoveredHost as Browsed } from "./bonjour.js";

/*
 * The client's discovery (remote-access spec, Goal 3: "the client picks the host from the
 * discovered list, or types an address"). Query-only, through macOS's own mDNSResponder (`dns-sd
 * -B` / `-L`, owner 2026-12-01: never an mDNS responder of our own, which once renamed this Mac).
 * Each instance's SRV target (`<LocalHostName>.local.`) is resolved to IPv4 addresses by the
 * system resolver (getaddrinfo asks mDNSResponder for `.local`): the LAN listener binds IPv4 only.
 *
 * E2E (`AFTERMATH_TEST_REMOTE_BIND=127.0.0.1`): every test host on this Mac binds loopback, so the
 * one address to dial is that bind; the target (this Mac's own name) would resolve to its LAN
 * addresses, where no test host listens.
 */

const RESOLVE_TIMEOUT_MS = 2_000;
const IPV4 = 4;

export interface DiscoveryConfig {
  /** The service type to browse (`BONJOUR_SERVICE_TYPE`, or a per-test type). */
  readonly type: string;
  /** E2E: the address every test host binds; used instead of resolving the target. */
  readonly testBind: string | undefined;
  /** The host ids this Mac holds a pairing with, read on every change. */
  readonly pairedHostIds: Effect.Effect<ReadonlySet<string>>;
}

const resolveTarget = async (target: string): Promise<string[]> => {
  const name = target.replace(/\.$/, "");
  const timeout = new Promise<string[]>((resolve) => setTimeout(() => resolve([]), RESOLVE_TIMEOUT_MS).unref());
  const found = lookup(name, { all: true, family: IPV4 })
    .then((all) => [...new Set(all.map((a) => a.address))])
    .catch(() => [] as string[]);
  return Promise.race([found, timeout]);
};

/** The hosts advertising now: a new list on every arrival or departure (hosts with no address are left out). */
export const discoverHosts = (config: DiscoveryConfig): Stream.Stream<readonly DiscoveredHost[]> => {
  const resolved = new Map<string, Promise<string[]>>();
  const addressesOf = (host: Browsed): Promise<string[]> => {
    if (config.testBind !== undefined) return Promise.resolve([config.testBind]);
    let pending = resolved.get(host.target);
    if (pending === undefined) {
      pending = resolveTarget(host.target);
      resolved.set(host.target, pending);
      // A failed resolution is tried again on the next change.
      void pending.then((list) => {
        if (list.length === 0) resolved.delete(host.target);
      });
    }
    return pending;
  };
  return browse(config.type).pipe(
    Stream.mapEffect((hosts) =>
      Effect.gen(function* () {
        const paired = yield* config.pairedHostIds;
        const withAddresses = yield* Effect.promise(() => Promise.all(hosts.map(async (h) => ({ h, addresses: await addressesOf(h) }))));
        // One row per host id (an instance seen on two interfaces is one host).
        const byId = new Map<string, DiscoveredHost>();
        for (const { h, addresses } of withAddresses) {
          if (addresses.length === 0 || byId.has(h.hostId)) continue;
          byId.set(h.hostId, { hostId: h.hostId, name: h.name, addresses, port: h.port, paired: paired.has(h.hostId) });
        }
        return [...byId.values()];
      }),
    ),
  );
};
