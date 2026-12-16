import { RELAY_AUDIENCE_PREFIX, RELAY_TICKET_TYP } from "../src/index.ts";
import { b64url } from "../src/ticket.ts";

/** A test ticket issuer (as the auth Worker signs them), and its JWKS entry. */

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const enc = new TextEncoder();

export const testIssuer = async () => {
  const key = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "k-test" };
  const sign = async (privateKey: CryptoKey, payload: Record<string, unknown>) => {
    const input = `${b64url(enc.encode(JSON.stringify({ alg: "ES256", kid: "k-test", typ: RELAY_TICKET_TYP })))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
    return `${input}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(input))))}`;
  };
  return { key, jwk, sign };
};

/** The claims of a ticket for `hostId`'s room, valid for a minute from `nowS`. */
export const ticketClaimsFor = (hostId: string, role: string, sub: string, nowS: number) => ({ aud: `${RELAY_AUDIENCE_PREFIX}${hostId}`, role, sub, exp: nowS + 60 });
