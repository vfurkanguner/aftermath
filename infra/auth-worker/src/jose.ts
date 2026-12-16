/*
 * The little JOSE this Worker needs, on Web Crypto only: ES256 JWTs signed with `SIGNING_KEY`,
 * their verification (each kind of token has its own `typ`, so one can never pass for another),
 * the public JWKS (with the previous key during a rotation), RS256 verification for Apple's ID
 * tokens, and Apple's ES256 client secret.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const b64urlDecode = (text: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const b64urlJson = (value: unknown): string => b64url(encoder.encode(JSON.stringify(value)));

/** `bytes` random bytes as base64url (32 bytes: 43 characters, a valid PKCE verifier). */
export const randomToken = (bytes = 32): string => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

export const sha256 = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
export const sha256b64url = async (text: string): Promise<string> => b64url(await sha256(text));
export const sha256Hex = async (text: string): Promise<string> => [...(await sha256(text))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Constant-time string comparison (both sides are short, public-length values). */
export const sameString = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export type JwtPayload = Record<string, unknown>;
export interface PublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  alg: "ES256";
  use: "sig";
}

export interface SigningKeys {
  kid: string;
  privateKey: CryptoKey;
  /** kid → verification key: the current key and, during a rotation, the previous one. */
  publicKeys: Map<string, CryptoKey>;
  jwks: PublicJwk[];
}

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const ES256 = { name: "ECDSA", hash: "SHA-256" } as const;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** RFC 7638 thumbprint of an EC public key: the kid when the JWK has none. */
const thumbprint = async (jwk: { crv: string; kty: string; x: string; y: string }): Promise<string> =>
  sha256b64url(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));

interface EcJwk {
  kty?: unknown;
  crv?: unknown;
  x?: unknown;
  y?: unknown;
  d?: unknown;
  kid?: unknown;
}

const ecPublic = async (jwk: EcJwk): Promise<{ publicJwk: PublicJwk; key: CryptoKey }> => {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("not a P-256 JWK");
  const base = { kty: "EC" as const, crv: "P-256" as const, x: jwk.x, y: jwk.y };
  const kid = typeof jwk.kid === "string" && jwk.kid !== "" ? jwk.kid : await thumbprint(base);
  const key = await crypto.subtle.importKey("jwk", base, EC, true, ["verify"]);
  return { publicJwk: { ...base, kid, alg: "ES256", use: "sig" }, key };
};

let cached: { source: string; keys: Promise<SigningKeys> } | undefined;

/** The signing keys from `SIGNING_KEY` (and `SIGNING_KEY_PREVIOUS`); kept per isolate. Throws when unusable. */
export const signingKeys = (current: string | undefined, previous: string | undefined): Promise<SigningKeys> => {
  if (current === undefined || current.trim() === "") return Promise.reject(new Error("SIGNING_KEY is not set"));
  const source = `${current}\n${previous ?? ""}`;
  if (cached?.source === source) return cached.keys;
  const keys = (async (): Promise<SigningKeys> => {
    const jwk = JSON.parse(current) as EcJwk;
    if (typeof jwk.d !== "string") throw new Error("SIGNING_KEY has no private part");
    const { publicJwk, key } = await ecPublic(jwk);
    const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, d: jwk.d }, EC, false, ["sign"]);
    const publicKeys = new Map([[publicJwk.kid, key]]);
    const jwks = [publicJwk];
    if (previous !== undefined && previous.trim() !== "") {
      const old = await ecPublic(JSON.parse(previous) as EcJwk);
      if (!publicKeys.has(old.publicJwk.kid)) {
        publicKeys.set(old.publicJwk.kid, old.key);
        jwks.push(old.publicJwk);
      }
    }
    return { kid: publicJwk.kid, privateKey, publicKeys, jwks };
  })();
  cached = { source, keys };
  keys.catch(() => {
    if (cached?.keys === keys) cached = undefined;
  });
  return keys;
};

export const signJwt = async (keys: SigningKeys, typ: string, payload: JwtPayload): Promise<string> => {
  const input = `${b64urlJson({ alg: "ES256", kid: keys.kid, typ })}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign(ES256, keys.privateKey, encoder.encode(input));
  return `${input}.${b64url(signature)}`;
};

const split = (token: string): { header: JwtPayload; payload: JwtPayload; input: string; signature: Uint8Array<ArrayBuffer> } | null => {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 16384) return null;
  const [h, p, s] = parts as [string, string, string];
  try {
    const header = JSON.parse(decoder.decode(b64urlDecode(h))) as unknown;
    const payload = JSON.parse(decoder.decode(b64urlDecode(p))) as unknown;
    if (typeof header !== "object" || header === null || typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
    return { header: header as JwtPayload, payload: payload as JwtPayload, input: `${h}.${p}`, signature: b64urlDecode(s) };
  } catch {
    return null;
  }
};

/**
 * The payload of a JWT this Worker signed, with this `typ`, still within `exp` at `nowS`; null
 * otherwise. Every token it signs carries an `exp`.
 */
export const verifyJwt = async (keys: SigningKeys, token: string, typ: string, nowS: number): Promise<JwtPayload | null> => {
  const parts = split(token);
  if (parts === null || parts.header.alg !== "ES256" || parts.header.typ !== typ || typeof parts.header.kid !== "string") return null;
  const key = keys.publicKeys.get(parts.header.kid);
  if (key === undefined) return null;
  const ok = await crypto.subtle.verify(ES256, key, parts.signature, encoder.encode(parts.input));
  if (!ok) return null;
  const exp = parts.payload.exp;
  return typeof exp === "number" && exp > nowS ? parts.payload : null;
};

/** The payload of a JWT without checking its signature: only for an ID token read straight off a provider's token endpoint over TLS (OIDC Core 3.1.3.7). */
export const unverifiedPayload = (token: string): JwtPayload | null => split(token)?.payload ?? null;

export interface RsaJwk {
  kty: string;
  kid?: string;
  alg?: string;
  n?: string;
  e?: string;
}

/** The payload of an RS256 JWT signed by one of `jwks`; null when no key matches or the signature fails. Claims are the caller's. */
export const verifyRs256 = async (jwks: RsaJwk[], token: string): Promise<JwtPayload | null> => {
  const parts = split(token);
  if (parts === null || parts.header.alg !== "RS256") return null;
  const jwk = jwks.find((k) => k.kty === "RSA" && k.kid === parts.header.kid);
  if (jwk === undefined || typeof jwk.n !== "string" || typeof jwk.e !== "string") return null;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, RS256, false, ["verify"]);
    return (await crypto.subtle.verify(RS256, key, parts.signature, encoder.encode(parts.input))) ? parts.payload : null;
  } catch {
    return null;
  }
};

const pemBody = (pem: string): Uint8Array<ArrayBuffer> => {
  // Drop the PEM armor lines (`-----BEGIN …-----` / `-----END …-----`), keep the base64 body.
  const body = pem.replace(/-{5}(BEGIN|END) [A-Z0-9 ]+-{5}/g, "").replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

export const APPLE_ISSUER = "https://appleid.apple.com";
/** A minted Apple client secret lives this long: one sign-in needs seconds; Apple allows six months. */
export const APPLE_SECRET_TTL_S = 300;

/** An APNs provider token: `{ alg: ES256, kid }.{ iss: teamId, iat }`, signed with the APNs `.p8` key. Throws on a bad key. */
export const apnsProviderToken = async (apns: { teamId: string; keyId: string; privateKey: string }, nowS: number): Promise<string> => {
  const key = await crypto.subtle.importKey("pkcs8", pemBody(apns.privateKey), EC, false, ["sign"]);
  const input = `${b64urlJson({ alg: "ES256", kid: apns.keyId })}.${b64urlJson({ iss: apns.teamId, iat: nowS })}`;
  const signature = await crypto.subtle.sign(ES256, key, encoder.encode(input));
  return `${input}.${b64url(signature)}`;
};

/** Sign in with Apple's client secret: an ES256 JWT signed with the `.p8` key. Throws when the key is not a P-256 PKCS#8 key. */
export const appleClientSecret = async (
  apple: { teamId: string; servicesId: string; keyId: string; privateKey: string },
  nowS: number,
): Promise<string> => {
  const key = await crypto.subtle.importKey("pkcs8", pemBody(apple.privateKey), EC, false, ["sign"]);
  const input = `${b64urlJson({ alg: "ES256", kid: apple.keyId, typ: "JWT" })}.${b64urlJson({
    iss: apple.teamId,
    sub: apple.servicesId,
    aud: APPLE_ISSUER,
    iat: nowS,
    exp: nowS + APPLE_SECRET_TTL_S,
  })}`;
  const signature = await crypto.subtle.sign(ES256, key, encoder.encode(input));
  return `${input}.${b64url(signature)}`;
};
