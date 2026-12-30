import type { Duplex } from "node:stream";
import { type FilterProxy, makeFilterProxy, type ProxyGrant } from "../headless-shell/proxy.js";
import { isReservedLocalPort } from "../ports/local-connect.js";
import type { Tunnels, TunnelTo } from "../ports/port-tunnel.js";

/*
 * The browser tabs, on this Mac, of threads that work on another machine. Their pages are that
 * machine's agent's to choose, so they get a browser session of their own (`key`: none of this Mac's
 * cookies) whose every connection goes through a proxy here: `localhost` is that machine, the web is
 * the web, and this Mac's own servers and networks are closed (`headless-shell/proxy.ts`, `away`).
 */

/** Where a thread works: null: here. `peer` null: it went away and is not followed; its localhost is no one's. */
export type AwayPlace = { readonly hostId: string; readonly peer: { readonly threadId: string } | null } | null;

export interface AwayRoute {
  /** Whose cookies its pages share: the machine's. */
  readonly key: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
}

export interface AwayRoutes {
  /** How `threadId`'s tabs are to reach anything; null: it works here, as any tab. */
  readonly route: (threadId: string, projectId: string) => Promise<AwayRoute | null>;
  /** A person uses a page of that thread's. */
  readonly used: (threadId: string) => void;
  readonly close: () => Promise<void>;
}

/** How long a page a person used counts as looked at: one forgotten in a tab goes on asking by itself for ever. */
const LOOKED_AT_MS = 30 * 60_000;
const TELL_EVERY_MS = 60_000;

export const makeAwayRoutes = (opts: {
  readonly placeOf: (threadId: string) => Promise<AwayPlace>;
  readonly connect: (hostId: string) => TunnelTo;
  readonly tunnels: Tunnels;
  readonly resolve?: (host: string) => Promise<ReadonlyArray<string>>;
  readonly framesOn?: (port: number) => boolean;
  readonly now?: () => number;
  readonly tellEveryMs?: number;
}): AwayRoutes => {
  const now = opts.now ?? Date.now;
  let proxy: Promise<FilterProxy> | null = null;
  const theProxy = (): Promise<FilterProxy> => {
    proxy ??= makeFilterProxy({
      ownPorts: () => new Set(),
      connectLocal: () => Promise.reject(new Error("refused")),
      ...(opts.resolve === undefined ? {} : { resolve: opts.resolve }),
    });
    proxy.catch(() => (proxy = null));
    return proxy;
  };
  interface Kept {
    readonly grant: ProxyGrant;
    /** The threads that asked for it, the latest last: a port two of them hold is the latest one's. */
    readonly threads: Set<string>;
  }
  /** By project and machine, as the browser sessions are. */
  const kept = new Map<string, Promise<Kept>>();
  /** By machine: until when a person counts as looking. */
  const looked = new Map<string, number>();
  /** By machine: when a page last asked it for something. A person on a page of the web keeps no machine awake. */
  const reached = new Map<string, number>();
  const tell = (): void => {
    for (const [hostId, until] of looked) {
      if (now() < until) opts.tunnels.seen(hostId, opts.connect(hostId));
      else looked.delete(hostId);
    }
  };
  const timer = setInterval(tell, opts.tellEveryMs ?? TELL_EVERY_MS);
  timer.unref();

  const dial = async (hostId: string, threads: ReadonlySet<string>, port: number): Promise<Duplex> => {
    for (const threadId of [...threads].reverse()) {
      // Asked again each time: a thread that came back has nothing there any more.
      const place = await opts.placeOf(threadId);
      if (place?.hostId !== hostId || place.peer === null) continue;
      reached.set(hostId, now());
      return opts.tunnels.dial({ hostId, threadId: place.peer.threadId, port, connect: opts.connect(hostId) });
    }
    throw new Error("refused");
  };

  return {
    route: async (threadId, projectId) => {
      const place = await opts.placeOf(threadId);
      if (place === null) return null;
      const { hostId } = place;
      const id = `${projectId} ${hostId}`;
      let own = kept.get(id);
      if (own === undefined) {
        own = theProxy().then((p) => {
          const threads = new Set<string>();
          return { threads, grant: p.grant({ kind: "away", connect: (port) => dial(hostId, threads, port), framesOn: opts.framesOn ?? isReservedLocalPort }) };
        });
        kept.set(id, own);
        own.catch(() => kept.delete(id));
      }
      const { grant, threads } = await own;
      threads.delete(threadId);
      threads.add(threadId);
      return { key: hostId, port: (await theProxy()).port, username: grant.username, password: grant.password };
    },
    used: (threadId) =>
      void opts.placeOf(threadId).then(
        (place) => {
          if (place === null) return;
          const fresh = now() < (looked.get(place.hostId) ?? 0);
          if (!fresh && now() - (reached.get(place.hostId) ?? -Infinity) > LOOKED_AT_MS) return;
          looked.set(place.hostId, now() + LOOKED_AT_MS);
          if (!fresh) opts.tunnels.seen(place.hostId, opts.connect(place.hostId));
        },
        () => undefined,
      ),
    close: async () => {
      clearInterval(timer);
      await proxy?.then((p) => p.close(), () => undefined);
    },
  };
};
