import { startRelayServer } from "./node.ts";
import { type Jwk, jwksVerifier } from "./ticket.ts";

/*
 * The standalone relay's entry point (`node src/main.ts`, or the Docker image in `infra/relay`).
 *
 *   RELAY_PORT     port to listen on (default 8787)
 *   RELAY_ISSUER   the auth Worker whose tickets it admits (default https://auth.getaftermath.co)
 *   RELAY_STATS_TOKEN  optional: a bearer for GET /stats
 *
 * The Worker's public keys are fetched at start and again every 10 minutes, so a key rotation
 * reaches the relay without a restart.
 */

const issuer = (process.env.RELAY_ISSUER ?? "https://auth.getaftermath.co").replace(/\/+$/, "");
const port = Number(process.env.RELAY_PORT ?? "8787");

const loadKeys = async () => {
  const response = await fetch(`${issuer}/jwks`);
  if (!response.ok) throw new Error(`jwks: HTTP ${response.status}`);
  const body = (await response.json()) as { keys?: Jwk[] };
  return jwksVerifier(body.keys ?? []);
};

let verify = await loadKeys();
setInterval(() => {
  loadKeys()
    .then((v) => {
      verify = v;
    })
    .catch(() => undefined);
}, 10 * 60 * 1000).unref();

const server = await startRelayServer({ port, verify: (token) => verify(token), statsToken: process.env.RELAY_STATS_TOKEN });
process.stdout.write(`relay listening on ${server.port} (tickets from ${issuer})\n`);
const stop = () => void server.close().then(() => process.exit(0));
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
