import { randomUUID } from "node:crypto";
import { KEY_METHODS, type KeyMethod, keyServiceOf, type VaultKey } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import type { Answer } from "./issues.js";

/*
 * The owner's keys (`vault.ts` in contracts). A key is written sealed, together with the address it
 * is for: a row whose address was changed by hand no longer opens. It is opened only to make the
 * request here, over https, to that one address, following no redirect; what comes back is cleaned
 * of the key before the bot reads it.
 */

interface Row extends Omit<VaultKey, "bots"> {
  readonly sealed: string;
}
const COLUMNS = "id, name, host, sealed, created_at AS createdAt, used_at AS usedAt";
/** On a cloud host: a key that came along with a bot of a Mac (`cover.ts`), not one of the host's own. */
export const COVER_KEY = "cover:";
const bare = ({ sealed: _sealed, ...k }: Row): Omit<VaultKey, "bots"> => k;

export const listKeys = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`SELECT ${COLUMNS} FROM vault_keys WHERE id NOT LIKE '${COVER_KEY}%' ORDER BY created_at, rowid`);
    const uses = yield* sql<{ readonly botId: string; readonly keyId: string }>`SELECT bot_id AS botId, key_id AS keyId FROM bot_keys ORDER BY rowid`;
    return rows.map((r): VaultKey => ({ ...bare(r), bots: uses.filter((u) => u.keyId === r.id).map((u) => u.botId) }));
  }).pipe(Effect.orDie);
export const keysOfBot = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<Row>(`SELECT ${COLUMNS} FROM vault_keys WHERE id IN (SELECT key_id FROM bot_keys WHERE bot_id = ?) ORDER BY created_at, rowid`, [botId]);
  }).pipe(Effect.orDie);

const sealedOf = (sealer: Sealer, host: string, secret: string): string => sealer.seal(new Uint8Array(Buffer.from(JSON.stringify({ host, secret }), "utf8")));
export const secretOf = (sealer: Sealer, key: Row): string | null => {
  try {
    const { host, secret } = JSON.parse(Buffer.from(sealer.open(key.sealed)).toString("utf8")) as { host?: unknown; secret?: unknown };
    return host === key.host && typeof secret === "string" ? secret : null;
  } catch {
    return null;
  }
};

export const insertKey = (sealer: Sealer, k: { readonly id?: string; readonly name: string; readonly host: string; readonly secret: string }, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = k.id ?? randomUUID();
    yield* sql`INSERT INTO vault_keys (id, name, host, sealed, created_at) VALUES (${id}, ${k.name}, ${k.host}, ${sealedOf(sealer, k.host, k.secret)}, ${nowMs})`;
    return id;
  }).pipe(Effect.orDie);
export const replaceSecret = (sealer: Sealer, k: Pick<VaultKey, "id" | "host">, secret: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE vault_keys SET sealed = ${sealedOf(sealer, k.host, secret)} WHERE id = ${k.id}`;
  }).pipe(Effect.orDie);
export const removeKey = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM vault_keys WHERE id = ${id}`;
  }).pipe(Effect.orDie);
export const setBotKey = (botId: string, keyId: string, on: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (on) yield* sql`INSERT INTO bot_keys (bot_id, key_id) VALUES (${botId}, ${keyId}) ON CONFLICT DO NOTHING`;
    else yield* sql`DELETE FROM bot_keys WHERE bot_id = ${botId} AND key_id = ${keyId}`;
  }).pipe(Effect.orDie);
const used = (id: string, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE vault_keys SET used_at = ${nowMs} WHERE id = ${id}`;
  }).pipe(Effect.orDie);

// ── The request ───────────────────────────────────────────────────────────────────────────

export interface KeyCall {
  readonly key: string;
  readonly method: KeyMethod;
  readonly path: string;
  readonly body?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** "X-Api-Key: KEY": where the service takes it. */
  readonly auth?: string | undefined;
}
const TIMEOUT_MS = 30_000;
const BYTES_MAX = 400_000;
const TEXT_MAX = 20_000;
const BODY_MAX = 200_000;
/** What a bot may set itself: nothing that says who asks, or that another method is meant. */
const HEADER_OK = /^(accept|content-type|idempotency-key|if-none-match|[a-z]+(-[a-z]+)?-version)$/;
const AUTH = /^([A-Za-z][A-Za-z0-9-]{0,40}):\s*(?:([A-Za-z]{1,16})\s+)?KEY$/;
const NEVER_AUTH = new Set(["host", "cookie", "content-length", "content-type", "connection", "transfer-encoding", "origin", "referer"]);

/** The header the key goes in; null: `auth` is not in the form. */
export const authHeader = (auth: string, secret: string): readonly [string, string] | null => {
  const m = AUTH.exec(auth.trim());
  if (m === null || NEVER_AUTH.has(m[1]!.toLowerCase())) return null;
  const [name, scheme] = [m[1]!, m[2]];
  if (scheme === undefined) return [name, secret];
  return [name, scheme.toLowerCase() === "basic" ? `Basic ${Buffer.from(secret.includes(":") ? secret : `${secret}:`, "utf8").toString("base64")}` : `${scheme} ${secret}`];
};
/** The address of a call: always on the key's own host; null: the path is not one. */
export const addressOf = (host: string, path: string): URL | null => {
  if (!path.startsWith("/") || /[\s\\]/.test(path)) return null;
  try {
    const url = new URL(`https://${host}${path}`);
    return url.protocol === "https:" && url.host === host && url.username === "" && url.password === "" ? url : null;
  } catch {
    return null;
  }
};
/** What the bot reads never has the key in it, also not as it was sent. */
export const without = (text: string, secret: string): string => {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/=+$/, "");
  const forms = [...new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), b64(secret), b64(`${secret}:`)])].toSorted((a, b) => b.length - a.length);
  return forms.reduce((t, f) => t.split(f).join("[key]"), text);
};

const read = async (res: Response): Promise<{ readonly bytes: Buffer; readonly cut: boolean }> => {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  for (let r = await reader?.read(); r !== undefined && !r.done; r = await reader!.read()) {
    chunks.push(r.value);
    size += r.value.length;
    if (size > BYTES_MAX) {
      await reader!.cancel().catch(() => undefined);
      return { bytes: Buffer.concat(chunks), cut: true };
    }
  }
  return { bytes: Buffer.concat(chunks), cut: false };
};

export interface KeyDeps {
  readonly sealer: Sealer | undefined;
  readonly now: () => number;
  readonly fetch?: typeof fetch;
  /** E2E only: a loopback stand-in for every service. */
  readonly origin?: string | undefined;
}
const no = (why: string): Answer<string> => ({ ok: false, why });

/** One request with one of the bot's keys, as they are switched on at this moment. */
export const callWithKey = (deps: KeyDeps, botId: string, c: KeyCall) =>
  Effect.gen(function* () {
    const key = (yield* keysOfBot(botId)).find((k) => k.name.toLowerCase() === c.key.toLowerCase());
    if (key === undefined) return no(`You have no key called ${c.key}.`);
    if (!KEY_METHODS.includes(c.method)) return no("That method does not work here.");
    const url = addressOf(key.host, c.path);
    if (url === null) return no(`path must start with / and stays on ${key.host}.`);
    if (c.body !== undefined && (c.method === "GET" || c.body.length > BODY_MAX)) return no(c.method === "GET" ? "A GET has no body: put it in the path." : "The body is too long.");
    const headers = new Headers({ accept: "application/json", "user-agent": "Aftermath" });
    if (c.body !== undefined) headers.set("content-type", /^\s*[[{]/.test(c.body) ? "application/json" : "application/x-www-form-urlencoded");
    for (const [name, value] of Object.entries(c.headers ?? {})) {
      if (!HEADER_OK.test(name.toLowerCase())) return no(`The header ${name} cannot be set.`);
      if (!/^[\x20-\x7e]{1,500}$/.test(value)) return no(`The header ${name} has a value that cannot be sent.`);
      headers.set(name, value);
    }
    const secret = deps.sealer === undefined ? null : secretOf(deps.sealer, key);
    if (secret === null) return no("The key cannot be opened on this machine. Your owner has to save it again.");
    const auth = authHeader(c.auth ?? keyServiceOf(key.host)?.auth ?? "Authorization: Bearer KEY", secret);
    if (auth === null) return no("auth must look like “X-Api-Key: KEY”.");
    headers.set(auth[0], auth[1]);
    yield* used(key.id, deps.now());
    const target = deps.origin === undefined ? url : new URL(`${url.pathname}${url.search}`, deps.origin);
    return yield* Effect.promise(async (): Promise<Answer<string>> => {
      try {
        const res = await (deps.fetch ?? fetch)(target, { method: c.method, headers, ...(c.body === undefined ? {} : { body: c.body }), redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
        const { bytes, cut } = await read(res);
        const type = res.headers.get("content-type") ?? "";
        const text = bytes.includes(0) ? "(Not text.)" : without(bytes.toString("utf8"), secret);
        const to = res.status >= 300 && res.status < 400 ? ` It points to ${without(res.headers.get("location") ?? "another address", secret)}, which was not followed.` : "";
        const head = `${res.status}${type === "" ? "" : ` ${type.split(";")[0]}`}.${to}`;
        const said = `${head}\n\n${text.slice(0, TEXT_MAX)}${cut || text.length > TEXT_MAX ? "\n(Cut here. Ask for less.)" : ""}`;
        return res.ok ? { ok: true, value: said } : no(said);
      } catch (e) {
        // Never the error's own words: they may carry the request.
        return no(e instanceof Error && e.name === "TimeoutError" ? `${key.host} took too long. If this changed something, look before you try again.` : `${key.host} could not be reached.`);
      }
    });
  });
