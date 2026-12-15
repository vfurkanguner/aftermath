/*
 * The `aftermath` CLI's loopback routes (own servers): what the running server answers the CLI on
 * the same machine. Every route needs the access token, sent as `Authorization: Bearer <token>`
 * (never in a URL, an argument or a log). No route answers a secret; the claim code is the one
 * thing `pair` exists to show, to the server's own user.
 *
 *   GET  /cli/status   → CliStatus
 *   GET  /cli/pair     → CliPairOffer (the current offer; a fresh code once the last expired)
 *   POST /cli/pair     → CliPairOffer with a new code (`aftermath pair --new`)
 */

export const CLI_STATUS_PATH = "/cli/status";
export const CLI_PAIR_PATH = "/cli/pair";
export const CLI_PATH_PREFIX = "/cli/";

export interface CliDirectInfo {
  /** `host:port` clients dial. */
  readonly publicAddress: string;
  readonly publicPort: number;
  /** The endpoint's own listener port (all interfaces). */
  readonly listenPort: number;
  /** The endpoint terminates TLS itself; false: a TLS proxy sits in front. */
  readonly tls: boolean;
  /** Behind a proxy: per-IP limits read `X-Forwarded-For`. */
  readonly trustProxy: boolean;
  readonly machineKind: "server" | "cloud";
}

export interface CliStatus {
  readonly version: string;
  readonly ready: boolean;
  readonly port: number;
  /** null: no direct endpoint (loopback only). */
  readonly direct: CliDirectInfo | null;
  /** The account this own server is claimed by (name and email only); null: not paired yet. */
  readonly pairedAccount: { readonly name: string; readonly email: string } | null;
}

export type CliPairOffer =
  | { readonly state: "offer"; readonly link: string; readonly code: string; readonly expiresAt: string }
  | { readonly state: "claimed"; readonly account: { readonly name: string; readonly email: string } | null }
  | { readonly state: "no-endpoint"; readonly message: string }
  | { readonly state: "starting"; readonly message: string };
