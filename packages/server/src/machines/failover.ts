import { MACHINE_ROUTES, type MachineRoute, ROUTE_FAILOVER_COOLDOWN_MS } from "@aftermath/contracts";

/*
 * Route order and automatic failover (Cloud 2): a machine's routes are tried by kind — direct, LAN,
 * Tailscale, relay — keeping the caller's order within a kind (Bonjour's answer, then the last good
 * addresses). A route that failed is moved behind every route that did not, for
 * `ROUTE_FAILOVER_COOLDOWN_MS`; it is still tried (last), so when every route failed nothing is lost.
 * A success clears that route's failure.
 */

export interface KindedRoute {
  readonly kind: MachineRoute;
  readonly address: string;
  readonly port: number;
}

const rank = (kind: MachineRoute): number => MACHINE_ROUTES.indexOf(kind);
export const routeKeyOf = (r: KindedRoute): string => `${r.kind}|${r.address}|${r.port}`;

export interface Failover {
  /** `routes` in the order to try them now. */
  readonly order: <R extends KindedRoute>(routes: readonly R[]) => R[];
  /** One dial attempt ended: `won` reached the host (undefined: none did); the routes tried before it failed. */
  readonly record: <R extends KindedRoute>(tried: readonly R[], won: R | undefined) => void;
  /** The routes failing now (for the Machines view's diagnosis). */
  readonly failing: () => ReadonlySet<string>;
}

export const makeFailover = (now: () => number = Date.now): Failover => {
  const failedAt = new Map<string, number>();
  const cooling = (key: string): boolean => {
    const at = failedAt.get(key);
    if (at === undefined) return false;
    if (now() - at >= ROUTE_FAILOVER_COOLDOWN_MS) {
      failedAt.delete(key);
      return false;
    }
    return true;
  };
  return {
    order: (routes) =>
      routes
        .map((r, i) => ({ r, i, cool: cooling(routeKeyOf(r)) }))
        .sort((a, b) => Number(a.cool) - Number(b.cool) || rank(a.r.kind) - rank(b.r.kind) || a.i - b.i)
        .map((x) => x.r),
    record: (tried, won) => {
      for (const r of tried) {
        if (won !== undefined && routeKeyOf(r) === routeKeyOf(won)) break;
        failedAt.set(routeKeyOf(r), now());
      }
      if (won !== undefined) failedAt.delete(routeKeyOf(won));
    },
    failing: () => new Set([...failedAt.keys()].filter(cooling)),
  };
};
