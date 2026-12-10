import { createPrivateKey, sign } from "node:crypto";
import type { AppleClient } from "@aftermath/contracts";

/*
 * Sign in with Apple's client secret (amendment 2026-12-10): an ES256 JWT signed with the owner's
 * `.p8` key, in place of a static secret. Minted in memory (synchronously, `node:crypto`), never
 * stored, and short-lived: Apple allows up to six months; an hour is plenty for one sign-in and
 * limits a leaked one.
 */

export const APPLE_AUDIENCE = "https://appleid.apple.com";
/** A minted secret lives this long; `appleSecretCache` mints again a minute before it ends. */
export const APPLE_SECRET_TTL_S = 60 * 60;
const REMINT_MARGIN_S = 60;
const MS_PER_S = 1000;

const b64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

/** Throws when the key is not a P-256 PKCS#8 private key. */
export const mintAppleClientSecret = (client: AppleClient, nowMs: number = Date.now()): { jwt: string; expiresAtMs: number } => {
  const key = createPrivateKey({ key: client.privateKey, format: "pem" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("not a P-256 key");
  const iat = Math.floor(nowMs / MS_PER_S);
  const exp = iat + APPLE_SECRET_TTL_S;
  const header = b64url(JSON.stringify({ alg: "ES256", kid: client.keyId, typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: client.teamId, sub: client.servicesId, aud: APPLE_AUDIENCE, iat, exp }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key, dsaEncoding: "ieee-p1363" });
  return { jwt: `${header}.${payload}.${b64url(signature)}`, expiresAtMs: exp * MS_PER_S };
};

/** The current secret for `client`, minted again when it nears its end or the client changes; null when the key does not sign. */
export const appleSecretCache = (mint: typeof mintAppleClientSecret = mintAppleClientSecret) => {
  let held: { client: AppleClient; jwt: string; expiresAtMs: number } | undefined;
  return (client: AppleClient, nowMs: number = Date.now()): string | null => {
    if (held !== undefined && held.client === client && held.expiresAtMs - REMINT_MARGIN_S * MS_PER_S > nowMs) return held.jwt;
    try {
      const minted = mint(client, nowMs);
      held = { client, ...minted };
      return minted.jwt;
    } catch {
      held = undefined;
      return null;
    }
  };
};
