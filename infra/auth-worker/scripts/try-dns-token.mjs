// Tries a Cloudflare token the way hosts' names use it (see src/cloud/dns.ts): makes a record under
// the hosts' domain, finds it and removes it again. Reads the zone's name, the hosts' domain, the
// token and (optional) the zone's id from stdin, a line each. Prints the zone's id, never the token.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const [zoneName, domain, token, givenId] = readFileSync(0, "utf8").split("\n");
const fail = (text) => {
  console.error(text);
  process.exit(1);
};
const ask = async (method, path, body) => {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed = await response.json().catch(() => null);
  if (!response.ok || parsed?.success !== true) fail(`Cloudflare did not take it: ${parsed?.errors?.[0]?.message ?? `HTTP ${response.status}`}`);
  return parsed.result;
};

const zoneId = givenId || (await ask("GET", `/zones?name=${encodeURIComponent(zoneName)}`))[0]?.id;
if (!/^[0-9a-f]{32}$/.test(zoneId ?? "")) process.exit(2);
const name = `try-${randomBytes(4).toString("hex")}.${domain}`;
const made = await ask("POST", `/zones/${zoneId}/dns_records`, { type: "A", name, content: "192.0.2.1", ttl: 60, proxied: false });
const found = await ask("GET", `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(name)}`);
await ask("DELETE", `/zones/${zoneId}/dns_records/${made.id}`);
if (found.length !== 1) fail("The record that was made could not be found.");
console.log(zoneId);
