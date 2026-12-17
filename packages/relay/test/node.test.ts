import { jwksVerifier } from "../src/index.ts";
import { startRelayServer } from "../src/node.ts";
import { testIssuer, ticketClaimsFor } from "./issuer.ts";
import { relayConformance, type RelayUnderTest } from "./conformance.ts";

/** The standalone relay, admitting tickets signed by a test issuer (its JWKS, as `/jwks` serves it). */
relayConformance("standalone Node service", async (): Promise<RelayUnderTest> => {
  const issuer = await testIssuer();
  const forger = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  let nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
  const server = await startRelayServer({ host: "127.0.0.1", port: 0, verify: await jwksVerifier([issuer.jwk as never]), now: () => nowMs });
  const claims = (hostId: string, role: string, sub: string) => ticketClaimsFor(hostId, role, sub, Math.floor(nowMs / 1000));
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
