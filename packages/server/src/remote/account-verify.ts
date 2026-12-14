import { createHash } from "node:crypto";
import { PAIR_ID_TOKEN_MAX_AGE_S } from "@aftermath/contracts";
import { Data, Effect } from "effect";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

/*
 * The host's check of a Worker ID token (spec 2026-12-11): the signature against the auth Worker's
 * JWKS, `iss` exactly the issuer of the Worker's own discovery document, `aud` exactly the expected
 * client (one audience only), `exp` (and `iat`), `sub` present. Two callers:
 *
 * - Mac pairing (remote-access spec, "Pairing protocol", step 3): `aud` `aftermath-desktop`, `nonce`
 *   exactly the pairing's expected nonce, and the token no older than the pairing window;
 * - a phone admitted by its account over Noise: `aud` `aftermath-ios`; the caller then checks `sub`
 *   against this Mac's account.
 *
 * Any failure is the same `Invalid`. The token itself is never logged or kept.
 */

export class Invalid extends Data.TaggedError("Invalid")<{}> {}

export interface VerifiedAccount {
  readonly sub: string;
  readonly name: string | null;
  readonly email: string | null;
}

/** How long a discovery document and its key set are reused (keys rotate; jose refetches on a miss). */
const DISCOVERY_CACHE_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;
const BASE_CLAIMS = ["iat", "exp", "aud", "iss", "sub"];
/** Clock tolerance for `exp`/`iat`, in seconds. */
const CLOCK_TOLERANCE_S = 30;

type Discovered = { readonly issuer: string; readonly jwks: JWTVerifyGetKey; readonly at: number };
const cache = new Map<string, Discovered>();

/** The issuer and key set of the auth Worker's discovery document (cached; Cloud 4d's policy check reads it too). */
export const discover = async (discoveryUrl: string): Promise<Discovered> => {
  const hit = cache.get(discoveryUrl);
  if (hit !== undefined && Date.now() - hit.at < DISCOVERY_CACHE_MS) return hit;
  const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error("discovery failed");
  const doc = (await response.json()) as { issuer?: unknown; jwks_uri?: unknown };
  if (typeof doc.issuer !== "string" || typeof doc.jwks_uri !== "string") throw new Error("discovery incomplete");
  const found: Discovered = { issuer: doc.issuer, jwks: createRemoteJWKSet(new URL(doc.jwks_uri)), at: Date.now() };
  cache.set(discoveryUrl, found);
  return found;
};

const stringClaim = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

export interface VerifyOptions {
  readonly discoveryUrl: string;
  /** The audience the token must name, alone. */
  readonly clientId: string;
  /** Pairing: the `nonce` claim must be exactly this, and the token no older than the pairing window. */
  readonly expectedNonce?: string | undefined;
  /** Cloud 2: the JWT header's `typ` must be exactly this (a host admission token). */
  readonly typ?: string | undefined;
}

/** Cloud 2: a host admission token's `nonce` for a client Noise static (base64url): SHA-256, base64url. */
export const hostTokenNonce = (noisePub: string): string => createHash("sha256").update(Buffer.from(noisePub, "base64url")).digest("base64url");

export const verifyAccountIdToken = (token: string, opts: VerifyOptions): Effect.Effect<VerifiedAccount, Invalid> =>
  Effect.tryPromise({
    try: async () => {
      if (opts.clientId === "") throw new Error("no audience");
      const { issuer, jwks } = await discover(opts.discoveryUrl);
      const pairing = opts.expectedNonce !== undefined;
      const { payload } = await jwtVerify(token, jwks, {
        issuer,
        audience: opts.clientId,
        requiredClaims: pairing ? [...BASE_CLAIMS, "nonce"] : BASE_CLAIMS,
        clockTolerance: CLOCK_TOLERANCE_S,
        ...(opts.typ === undefined ? {} : { typ: opts.typ }),
        ...(pairing ? { maxTokenAge: PAIR_ID_TOKEN_MAX_AGE_S } : {}),
      });
      // One audience only (an `aud` array naming others is refused too).
      if (payload.aud !== opts.clientId && !(Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === opts.clientId)) throw new Error("aud");
      if (pairing && payload.nonce !== opts.expectedNonce) throw new Error("nonce");
      const sub = stringClaim(payload.sub);
      if (sub === null) throw new Error("sub");
      return { sub, name: stringClaim(payload.name), email: stringClaim(payload.email) } satisfies VerifiedAccount;
    },
    catch: () => new Invalid(),
  });
