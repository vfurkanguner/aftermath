import { jwksVerifier, RELAY_AUDIENCE_PREFIX, RELAY_TICKET_TYP } from "../src/index.ts";
import { startRelayServer } from "../src/node.ts";
import { b64url } from "../src/ticket.ts";
import { relayConformance, type RelayUnderTest } from "./conformance.ts";

/** The standalone relay, admitting tickets signed by a test issuer (its JWKS, as `/jwks` serves it). */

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

relayConformance("standalone Node service", async (): Promise<RelayUnderTest> => {
  const issuer = await testIssuer();
  const forger = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  let nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
  const server = await startRelayServer({ host: "127.0.0.1", port: 0, verify: await jwksVerifier([issuer.jwk as never]), now: () => nowMs });
  const claims = (hostId: string, role: string, sub: string) => ({ aud: `${RELAY_AUDIENCE_PREFIX}${hostId}`, role, sub, exp: Math.floor(nowMs / 1000) + 60 });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    ticket: (hostId, role, sub) => issuer.sign(issuer.key.privateKey, claims(hostId, role, sub)),
    forgedTicket: (hostId, role, sub) => issuer.sign(forger.privateKey, claims(hostId, role, sub)),
    advance: (seconds) => {
      nowMs += seconds * 1000;
    },
    counters: async () => server.counters,
    close: () => server.close(),
  };
});
