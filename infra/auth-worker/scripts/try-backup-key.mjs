// Tries an R2 key pair the way hosts use it (see `keysFor` in src/cloud/backups.ts): keys for one
// folder write and delete there, and reach nothing outside it. Reads the account, bucket, access key
// id and secret from stdin, a line each. Prints no secret.
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const [account, bucket, keyId, secret] = readFileSync(0, "utf8").split("\n");
const host = `${account}.r2.cloudflarestorage.com`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();

const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const claims = { bucket, scope: "object-read-write", paths: { prefixPaths: ["hosts/try/"] }, sub: account, iss: keyId, aud: host, iat: now, exp: now + 300 };
const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
const jwt = `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`;
const session = Buffer.from(`jwt/${jwt}`).toString("base64");

/** One S3 request (AWS Signature Version 4). */
const ask = async (method, key, body = "") => {
  const at = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const day = at.slice(0, 8);
  const headers = { host, "x-amz-content-sha256": sha256(body), "x-amz-date": at, "x-amz-security-token": session };
  const names = Object.keys(headers).join(";");
  const canonical = [method, `/${bucket}/${key}`, "", ...Object.entries(headers).map(([k, v]) => `${k}:${v}`), "", names, headers["x-amz-content-sha256"]].join("\n");
  const scope = `${day}/auto/s3/aws4_request`;
  const signing = ["auto", "s3", "aws4_request"].reduce(hmac, hmac(`AWS4${sha256(jwt)}`, day));
  const signature = hmac(signing, ["AWS4-HMAC-SHA256", at, scope, sha256(canonical)].join("\n")).toString("hex");
  const { host: _, ...sent } = headers;
  const response = await fetch(`https://${host}/${bucket}/${key}`, {
    method,
    headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names}, Signature=${signature}` },
    ...(method === "PUT" ? { body } : {}),
  });
  const text = await response.text();
  return { status: response.status, code: /<Code>(\w+)<\/Code>/.exec(text)?.[1] ?? "" };
};

const fail = (what, { status, code }) => {
  console.error(`${what} (${status}${code === "" ? "" : ` ${code}`}).`);
  process.exit(1);
};

// Missing, not refused: restic starts a new repository only then.
const missing = await ask("GET", "hosts/try/none");
if (missing.status !== 404) fail(`Cloudflare did not accept them for ${bucket}`, missing);
const put = await ask("PUT", "hosts/try/key-test", "try");
if (put.status !== 200) fail(`Cloudflare did not accept them for ${bucket}`, put);
const outside = await ask("PUT", "hosts/other/key-test", "try");
if (outside.status !== 403) fail("The keys reach outside their folder", outside);
const read = await ask("GET", "hosts/other/key-test");
if (read.status !== 403) fail("The keys read outside their folder", read);
const gone = await ask("DELETE", "hosts/try/key-test");
if (gone.status !== 204) fail("The test file could not be deleted", gone);
console.log("The key works.");
