import { serverPairLinkText } from "@aftermath/contracts";
import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { DirectConfig } from "../machines/direct-config.js";
import type { ServerClaimControl } from "../machines/server-claim.js";
import { claimCodeText } from "../machines/server-claim.js";
import { CLI_PAIR_PATH, CLI_STATUS_PATH, type CliPairOffer, type CliStatus } from "./protocol.js";

/*
 * The server half of the `aftermath` CLI (`cli/protocol.ts`): status and the pair offer, read from
 * the running server rather than its logs. Behind the token guard like every loopback route.
 */

export interface CliRouteDeps {
  readonly version: string;
  readonly port: () => number;
  readonly ready: () => boolean;
  readonly direct: DirectConfig | undefined;
  /** Only an own server (`machineKind: server`) has a claim. */
  readonly claim: ServerClaimControl | undefined;
  /** The host identity, once the direct endpoint is up. */
  readonly directHost: () => { readonly hostId: string; readonly noisePub: string } | undefined;
}

const NO_STORE = { "cache-control": "no-store" } as const;

const accountOf = (o: { readonly name: string; readonly email: string } | undefined) => (o === undefined ? null : { name: o.name, email: o.email });

export const cliStatusOf = (deps: CliRouteDeps): Effect.Effect<CliStatus> =>
  Effect.gen(function* () {
    const owner = deps.claim === undefined ? undefined : yield* deps.claim.owner;
    const d = deps.direct;
    return {
      version: deps.version,
      ready: deps.ready(),
      port: deps.port(),
      direct:
        d === undefined
          ? null
          : { publicAddress: d.publicAddress, publicPort: d.publicPort, listenPort: d.port, tls: d.tls !== undefined, trustProxy: d.trustProxy, machineKind: d.machineKind },
      pairedAccount: accountOf(owner),
    };
  });

export const cliPairOfferOf = (deps: CliRouteDeps, fresh: boolean): Effect.Effect<CliPairOffer> =>
  Effect.gen(function* () {
    const d = deps.direct;
    if (d === undefined) {
      return { state: "no-endpoint", message: "no direct endpoint: set the direct port and public address (aftermath service install --direct-port … --public …)" } as const;
    }
    if (deps.claim === undefined) return { state: "no-endpoint", message: "a managed cloud host is paired by Aftermath, not by a pair link" } as const;
    const host = deps.directHost();
    if (host === undefined) return { state: "starting", message: "the direct endpoint is not up yet; try again in a few seconds" } as const;
    const offer = yield* deps.claim.offer(fresh);
    if (offer === undefined) return { state: "claimed", account: accountOf(yield* deps.claim.owner) } as const;
    return {
      state: "offer",
      link: serverPairLinkText({ hostId: host.hostId, noisePub: host.noisePub, address: d.publicAddress, port: d.publicPort, code: offer.code }),
      code: claimCodeText(offer.code),
      expiresAt: new Date(offer.until).toISOString(),
    } as const;
  });

const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE });

export const cliRoute = (deps: CliRouteDeps) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      yield* router.add("GET", CLI_STATUS_PATH, cliStatusOf(deps).pipe(Effect.map(json)));
      yield* router.add("GET", CLI_PAIR_PATH, cliPairOfferOf(deps, false).pipe(Effect.map(json)));
      yield* router.add("POST", CLI_PAIR_PATH, cliPairOfferOf(deps, true).pipe(Effect.map(json)));
    }),
  );
