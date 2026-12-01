import { Data, Effect } from "effect";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

/*
 * The host's check of a pairing client's Google ID token (remote-access spec, "Pairing protocol",
 * step 3): the signature against the issuer's JWKS and `iss` from the same OIDC discovery document
 * sign-in uses (Google's, or the fake issuer in E2E), `aud` one of the accepted client ids, `exp`
 * and `iat` (jose), and the `nonce` claim exactly the pairing's expected nonce. Any failure is the
 * same `Invalid`: the pairing is then "not verified". The token itself is never logged or kept.
 */

export class Invalid extends Data.TaggedError("Invalid")<{}> {}

export interface VerifiedGoogle {
  readonly sub: string;
  readonly name: string | null;
  readonly email: string | null;
}

/** How long a discovery document and its key set are reused (keys rotate; jose refetches on a miss). */
const DISCOVERY_CACHE_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;
/** Clock tolerance for `exp`/`iat`, in seconds. */
const CLOCK_TOLERANCE_S = 30;

type Discovered = { readonly issuer: string; readonly jwks: JWTVerifyGetKey; readonly at: number };
const cache = new Map<string, Discovered>();

const discover = async (discoveryUrl: string): Promise<Discovered> => {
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

export const verifyGoogleIdToken = (
  token: string,
  opts: { readonly discoveryUrl: string; readonly clientId: string | readonly string[]; readonly expectedNonce: string },
): Effect.Effect<VerifiedGoogle, Invalid> =>
  Effect.tryPromise({
    try: async () => {
      const audience = typeof opts.clientId === "string" ? [opts.clientId] : [...opts.clientId];
      if (audience.length === 0) throw new Error("no audience");
      const { issuer, jwks } = await discover(opts.discoveryUrl);
      const { payload } = await jwtVerify(token, jwks, { issuer, audience, clockTolerance: CLOCK_TOLERANCE_S });
      if (payload.nonce !== opts.expectedNonce) throw new Error("nonce");
      const sub = stringClaim(payload.sub);
      if (sub === null) throw new Error("sub");
      return { sub, name: stringClaim(payload.name), email: stringClaim(payload.email) } satisfies VerifiedGoogle;
    },
    catch: () => new Invalid(),
  });
