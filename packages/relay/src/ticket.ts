import { RELAY_AUDIENCE_PREFIX, RELAY_HOST_ID, RELAY_TICKET_TYP, type RelayTicket } from "./protocol.ts";

/*
 * Relay tickets: ES256 JWTs the auth Worker signs with its signing key (`typ` aftermath-relay+jwt,
 * `aud` aftermath-relay:<hostId>, `role`, `sub`, `exp`). The Worker checks them with its own keys;
 * a relay elsewhere fetches the Worker's public `/jwks` and checks them with `jwksVerifier`. Either
 * way `ticketClaims` decides the rest, so both hosts admit exactly the same tickets.
 */

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const ES256 = { name: "ECDSA", hash: "SHA-256" } as const;

export const b64urlDecode = (text: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

export const b64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const randomId = (bytes = 24): string => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** Constant-time comparison of two short public-length strings. */
export const sameString = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/** The ticket's claims, when they admit it to `hostId`'s room at `nowS`; null otherwise. */
export const ticketClaims = (payload: Record<string, unknown> | null, hostId: string, nowS: number): RelayTicket | null => {
  if (payload === null || !RELAY_HOST_ID.test(hostId)) return null;
  const { sub, aud, role, exp } = payload;
  if (typeof sub !== "string" || sub === "" || typeof exp !== "number" || exp <= nowS) return null;
  if (aud !== `${RELAY_AUDIENCE_PREFIX}${hostId}`) return null;
  if (role !== "host" && role !== "client") return null;
  return { sub, hostId, role, exp };
};

export interface Jwk {
  readonly kty: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
  readonly kid?: string;
}

/** Checks a ticket's signature against a JWKS (the auth Worker's `/jwks`): its payload, or null. */
export const jwksVerifier = async (jwks: readonly Jwk[]): Promise<(token: string) => Promise<Record<string, unknown> | null>> => {
  const keys = new Map<string, CryptoKey>();
  for (const jwk of jwks) {
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.kid !== "string") continue;
    keys.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]));
  }
  return async (token) => {
    const parts = token.split(".");
    if (parts.length !== 3 || token.length > 8192) return null;
    const [h, p, s] = parts as [string, string, string];
    try {
      const header = JSON.parse(decoder.decode(b64urlDecode(h))) as Record<string, unknown>;
      if (header.alg !== "ES256" || header.typ !== RELAY_TICKET_TYP || typeof header.kid !== "string") return null;
      const key = keys.get(header.kid);
      if (key === undefined) return null;
      if (!(await crypto.subtle.verify(ES256, key, b64urlDecode(s), encoder.encode(`${h}.${p}`)))) return null;
      const payload = JSON.parse(decoder.decode(b64urlDecode(p))) as unknown;
      return typeof payload === "object" && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
};
