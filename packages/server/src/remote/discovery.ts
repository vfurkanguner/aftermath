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
  /** This Mac's own host id (undefined before its first On), read on every change: never listed. */
  readonly ownHostId: Effect.Effect<string | undefined>;
}

const LOCAL_TARGET = /\.local\.?$/;
const targetName = (target: string): string => target.replace(LOCAL_TARGET, "").replace(/\.$/, "");

/**
 * The list the dialog shows (2026-12-11, two Macs both named "Furkan's MacBook Pro"): one row per
 * host id, never this Mac itself (its own advert, which only leads to its own refusal), hosts with no
 * address left out. Macs that share a name each get a `hint`: the host name they advertise under
 * when those differ, else their address and port.
 */
export const listHosts = (
  found: readonly { readonly host: Browsed; readonly addresses: readonly string[] }[],
  paired: ReadonlySet<string>,
  ownHostId: string | undefined,
): DiscoveredHost[] => {
  const byId = new Map<string, { host: Browsed; row: DiscoveredHost }>();
  for (const { host, addresses } of found) {
    if (addresses.length === 0 || byId.has(host.hostId) || host.hostId === ownHostId) continue;
    byId.set(host.hostId, { host, row: { hostId: host.hostId, name: host.name, addresses: [...addresses], port: host.port, paired: paired.has(host.hostId) } });
  }
  const entries = [...byId.values()];
  return entries.map(({ host, row }) => {
    const sameName = entries.filter((e) => e.row.name === row.name);
    if (sameName.length < 2) return row;
    const targets = new Set(sameName.map((e) => targetName(e.host.target)));
    const hint = targets.size === sameName.length && targetName(host.target) !== "" ? targetName(host.target) : `${row.addresses[0]}:${row.port}`;
    return { ...row, hint };
  });
};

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
        const own = yield* config.ownHostId;
        const found = yield* Effect.promise(() => Promise.all(hosts.map(async (host) => ({ host, addresses: await addressesOf(host) }))));
        // One row per host id (an instance seen on two interfaces is one host).
        return listHosts(found, paired, own);
      }),
    ),
  );
};
