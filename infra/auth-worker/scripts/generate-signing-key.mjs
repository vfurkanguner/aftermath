#!/usr/bin/env node
// Prints a new P-256 private JWK (with its kid) for the Worker's SIGNING_KEY, and its public half on
// stderr (for SIGNING_KEY_PREVIOUS during the next rotation). Nothing is written to disk.
//
//   node scripts/generate-signing-key.mjs | npx wrangler secret put SIGNING_KEY

const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", privateKey);
const thumb = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))));
const kid = Buffer.from(thumb).toString("base64url");
process.stdout.write(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid }));
process.stderr.write(`\npublic half (keep for SIGNING_KEY_PREVIOUS at the next rotation):\n${JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, kid })}\n`);
