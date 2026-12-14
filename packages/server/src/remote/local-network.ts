import { connect } from "node:net";
import type { ConnectError, DiscoveredHost, LocalNetworkState } from "@aftermath/contracts";
import { Effect, Schedule, Stream } from "effect";
import { connectErrorOf } from "./pairing-errors.js";

/*
 * Local Network privacy (2026-12-11). macOS asks once per app whether it may reach devices on the
 * local network; an ad-hoc signed build looks like a new app after each manual update, so the
 * permission can silently reset. A denied app's LAN connections fail with EHOSTUNREACH ("No route to
 * host") although ARP resolves, while mDNS (asked through the system's own mDNSResponder) still
 * works. So: each Mac discovery sees on a LAN address is probed with a plain TCP connect to its
 * advertised port. Any answer (connected, or refused: a packet came back) means the network is
 * reachable; "No route to host" from a Mac that does answer mDNS, with no LAN Mac reachable, is the
 * denied permission (or that Mac's AP isolation; the copy names both). Tailscale addresses are never
 * probed: they are not the local network.
 */

const PROBE_TIMEOUT_MS = 2_000;
/** A host's last probe is reused this long. */
const PROBE_TTL_MS = 30_000;

/** RFC 1918 private ranges and IPv4 link-local: the addresses Local Network privacy governs. */
export const isLanAddress = (address: string): boolean => {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const [a, b] = parts.map(Number) as [number, number];
  if (!parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
};

export type ProbeResult = "reached" | ConnectError;

/** The judgement from this round's probes (one per LAN Mac). */
export const judgeLocalNetwork = (results: readonly ProbeResult[]): LocalNetworkState => {
  if (results.some((r) => r === "reached" || r === "refused")) return "allowed";
  if (results.some((r) => r === "no-route")) return "denied";
  return "unknown";
};

/** One TCP connect: reached (or refused, which also proves a route), else what the OS said. */
export const probe = (address: string, port: number, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ProbeResult> =>
  new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const done = (result: ProbeResult) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done("timeout"), timeoutMs);
    socket.once("connect", () => done("reached"));
    socket.once("error", (error) => done(connectErrorOf(error).error));
  });

/**
 * The state at once (`unknown`), then on every change of what discovery sees and every
 * `PROBE_TTL_MS` while subscribed (the owner may turn the permission on with the same Macs in
 * sight): each discovered Mac's first LAN address is probed (at most once per `PROBE_TTL_MS`).
 * Each subscription keeps its own state: one Settings window never answers with another's verdict.
 */
export const watchLocalNetwork = (
  discovered: Stream.Stream<readonly DiscoveredHost[]>,
  probeOne: (address: string, port: number) => Promise<ProbeResult> = probe,
  everyMs: number = PROBE_TTL_MS,
): Stream.Stream<LocalNetworkState> =>
  Stream.suspend(() => {
    const cache = new Map<string, { at: number; result: Promise<ProbeResult> }>();
    let last: LocalNetworkState = "unknown";
    let hosts: readonly DiscoveredHost[] = [];
    const probed = (address: string, port: number): Promise<ProbeResult> => {
      const key = `${address}:${port}`;
      const hit = cache.get(key);
      if (hit !== undefined && Date.now() - hit.at < everyMs) return hit.result;
      const result = probeOne(address, port);
      cache.set(key, { at: Date.now(), result });
      return result;
    };
    const again = Stream.fromSchedule(Schedule.spaced(everyMs)).pipe(Stream.map(() => null));
    const rounds = Stream.merge(discovered, again).pipe(
      Stream.mapEffect((seen) =>
        Effect.promise(async () => {
          if (seen !== null) hosts = seen;
          const targets = hosts.flatMap((h) => {
            const lan = h.addresses.find(isLanAddress);
            return lan === undefined ? [] : [{ address: lan, port: h.port }];
          });
          // No LAN Mac in sight now: the last verdict stands.
          if (targets.length === 0) return last;
          last = judgeLocalNetwork(await Promise.all(targets.map((t) => probed(t.address, t.port))));
          return last;
        }),
      ),
    );
    return Stream.concat(Stream.succeed<LocalNetworkState>("unknown"), rounds).pipe(Stream.changes);
  });
