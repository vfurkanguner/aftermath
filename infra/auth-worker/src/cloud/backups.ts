import type { Ctx } from "../context.js";
import type { BackupBucket, Env } from "../env.js";
import { json } from "../http.js";
import { b64url, sha256b64url, sha256Hex } from "../jose.js";
import { unauthorized } from "../oidc.js";
import { RESTORE_TIMEOUT_S, type HostRow } from "./hosts.js";

/*
 * Daily backups of cloud hosts' disks, in a Cloudflare R2 bucket.
 *
 * The host itself makes them (restic, `backup-script.ts`): only what changed is sent, encrypted. It
 * never holds a key of the bucket: with its control token it asks for keys that work for a few hours
 * and only under its own folder, so one host can neither read nor delete another's backups. The
 * encryption password is derived per host from a secret kept here: a backup can be restored after
 * the disk (and everything on it) is gone.
 *
 * Off until every setting below exists. Removing a host deletes its backups with its disk.
 */

/** A first backup of a full disk takes a while; a stolen set of keys is worth little after this. */
export const KEYS_TTL_S = 6 * 60 * 60;
const DELETE_AT_ONCE = 1000;

interface BackupSettings {
  bucket: BackupBucket;
  bucketName: string;
  account: string;
  parentKeyId: string;
  secretKey: string;
  passwordKey: string;
}

const settings = (env: Env): BackupSettings | null => {
  const [bucketName, account, parentKeyId, secretKey, passwordKey] = [env.BACKUP_BUCKET, env.BACKUP_ACCOUNT_ID, env.BACKUP_PARENT_KEY_ID, env.BACKUP_SECRET_KEY, env.BACKUP_PASSWORD_KEY].map((v) => v?.trim() ?? "");
  if (env.BACKUPS === undefined || !bucketName || !account || !parentKeyId || !secretKey || !passwordKey) return null;
  return { bucket: env.BACKUPS, bucketName, account, parentKeyId, secretKey, passwordKey };
};

export const backupsOn = (env: Env): boolean => settings(env) !== null;

/** A host's folder in the bucket. The slash ends it: `c-1/` never covers `c-12/`. */
const folder = (hostId: string): string => `hosts/${hostId}/`;

const passwordOf = async (key: string, hostId: string): Promise<string> => {
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`backup:${hostId}`))));
};

const hostOf = async (ctx: Ctx): Promise<HostRow | null> => {
  const match = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(ctx.request.headers.get("authorization") ?? "");
  if (match === null) return null;
  return ctx.env.DB.prepare("SELECT * FROM cloud_hosts WHERE control_hash = ? AND state != 'removing'").bind(await sha256b64url(match[1]!)).first<HostRow>();
};

/**
 * Keys for one folder of the bucket, signed here with the parent token's secret (R2's "local
 * signing"): no call to Cloudflare, and a token of this one bucket is enough.
 */
const keysFor = async (s: BackupSettings, prefix: string, nowS: number) => {
  const part = (value: unknown): string => b64url(new TextEncoder().encode(JSON.stringify(value)));
  const claims = {
    bucket: s.bucketName,
    scope: "object-read-write",
    paths: { prefixPaths: [prefix] },
    sub: s.account,
    iss: s.parentKeyId,
    aud: `${s.account}.r2.cloudflarestorage.com`,
    iat: nowS,
    exp: nowS + KEYS_TTL_S,
  };
  const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(s.secretKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const jwt = `${signed}.${b64url(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(signed)))}`;
  return { id: s.parentKeyId, secret: await sha256Hex(jwt), session: btoa(`jwt/${jwt}`) };
};

/**
 * `POST /cloud/host/backup` (the host, with its control token): what restic needs, one `NAME=value`
 * a line (Docker's env file, so the host needs no JSON tool). 503 while backups are not set up.
 */
export const backupKeys = async (ctx: Ctx): Promise<Response> => {
  const row = await hostOf(ctx);
  if (row === null) return unauthorized();
  const s = settings(ctx.env);
  if (s === null) return json(503, { error: "not_set_up" });
  const keys = await keysFor(s, folder(row.id), ctx.nowS);
  const values = {
    AWS_ACCESS_KEY_ID: keys.id,
    AWS_SECRET_ACCESS_KEY: keys.secret,
    AWS_SESSION_TOKEN: keys.session,
    AWS_DEFAULT_REGION: "auto",
    RESTIC_REPOSITORY: `s3:https://${s.account}.r2.cloudflarestorage.com/${s.bucketName}/${folder(row.id).slice(0, -1)}`,
    RESTIC_PASSWORD: await passwordOf(s.passwordKey, row.id),
  };
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}\n`);
  return new Response(lines.join(""), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
};

/** `POST /cloud/host/backup/done`: a backup was stored. */
export const backupDone = async (ctx: Ctx): Promise<Response> => {
  const row = await hostOf(ctx);
  if (row === null) return unauthorized();
  await ctx.env.DB.prepare("UPDATE cloud_hosts SET backup_at = ? WHERE id = ?").bind(ctx.nowS, row.id).run();
  return json(200, { backupAt: ctx.nowS });
};

/**
 * `POST /cloud/host/backup/failed`: the host could not be filled from its backup. Its time for a restore
 * is over now: the next cron run stops its server and marks it `wake_failed`, and only then can it be tried again.
 */
export const restoreFailed = async (ctx: Ctx): Promise<Response> => {
  const row = await hostOf(ctx);
  if (row === null) return unauthorized();
  if (row.state !== "waking" || row.restoring_at === null) return json(409, { error: "not_restoring" });
  await ctx.env.DB.prepare("UPDATE cloud_hosts SET state_at = ? WHERE id = ? AND state = 'waking'").bind(ctx.nowS - RESTORE_TIMEOUT_S, row.id).run();
  return json(200, { state: "waking" });
};

/** Deletes a removed host's backups. Throws when the bucket refuses: the removal is then tried again. */
export const deleteBackups = async (env: Env, hostId: string): Promise<void> => {
  const bucket = env.BACKUPS;
  if (bucket === undefined) return;
  for (;;) {
    const { objects } = await bucket.list({ prefix: folder(hostId), limit: DELETE_AT_ONCE });
    if (objects.length === 0) return;
    await bucket.delete(objects.map((o) => o.key));
  }
};
