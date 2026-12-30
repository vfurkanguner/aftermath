import { hostByToken } from "./cloud/access.js";
import type { Ctx } from "./context.js";
import { DESKTOP_CLIENT } from "./clients.js";
import type { Bucket } from "./env.js";
import { json, notFound } from "./http.js";
import { randomToken } from "./jose.js";
import { bearer, unauthorized } from "./oidc.js";
import { accessView, changeAccess, isShareAccess, type ShareAccess } from "./share-access.js";

/*
 * Shared artifacts, the owner's side (the desktop app's token, or their own cloud host's):
 *
 * - `POST /shares`: stores an artifact's files and answers `{ id, url }`.
 * - `PUT /shares/<id>`: replaces them; the link stays.
 * - `DELETE /shares/<id>`: ends the link and deletes the files.
 * - `GET`, `PATCH /shares/<id>`: who the link opens for (`share-access.ts`).
 *
 * The body is one line of JSON (the manifest) and then every file's bytes, in the manifest's order.
 * The bytes are kept as one R2 object, so a share is replaced and deleted whole. What a link shows,
 * and to whom, is `share-pages.ts`.
 */

export const SHARE_BYTES_MAX = 32 * 1024 * 1024;
export const SHARE_FILES_MAX = 201;
export const SHARES_PER_ACCOUNT = 200;
export const ACCOUNT_BYTES_MAX = 1024 * 1024 * 1024;
const MANIFEST_MAX = 512 * 1024;
/** A design's screens (40), and the notes beside them (100). */
const SCREENS_MAX = 140;
const TITLE_MAX = 240;
const PATH_MAX = 512;
const SIZE_MAX = 4000;
const PLACE_MAX = 1_000_000;
export const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;

export interface ShareScreen {
  file: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface ShareFile {
  path: string;
  at: number;
  size: number;
}
export interface ShareRow {
  id: string;
  account_id: string;
  kind: "page" | "design";
  title: string;
  screens_json: string;
  files_json: string;
  object_key: string;
  access: ShareAccess;
  team_id: string | null;
  access_rev: number;
}

/** The bucket and the shares' own origin, when this deployment has both. */
export const sharing = (ctx: Ctx): { bucket: Bucket; origin: string } | null => {
  const origin = ctx.env.SHARE_URL?.trim();
  return ctx.env.SHARES === undefined || !origin ? null : { bucket: ctx.env.SHARES, origin };
};

export const shareRow = (ctx: Ctx, id: string): Promise<ShareRow | null> =>
  ctx.env.DB.prepare("SELECT id, account_id, kind, title, screens_json, files_json, object_key, access, team_id, access_rev FROM shares WHERE id = ?").bind(id).first<ShareRow>();

const refused = (status: number, error: string, description: string): Response => json(status, { error, error_description: description });
const whole = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const safePath = (path: unknown): path is string =>
  typeof path === "string" && path.length <= PATH_MAX && path.split("/").every((s) => s !== "" && s !== "." && s !== ".." && !/[\\\u0000-\u001f]/.test(s));

interface Upload {
  kind: "page" | "design";
  title: string;
  /** Who a new link opens for; apps from before there was a choice name none. */
  access: ShareAccess;
  screens: ShareScreen[];
  files: ShareFile[];
  bytes: Uint8Array;
}

/** The body, checked; a string says what is wrong with it. */
export const parseUpload = (body: Uint8Array): Upload | string => {
  const end = body.subarray(0, MANIFEST_MAX).indexOf(10);
  if (end < 0) return "the manifest line is missing or too long";
  let m: Record<string, unknown>;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, end))) as unknown;
    if (typeof value !== "object" || value === null) return "the manifest is not an object";
    m = value as Record<string, unknown>;
  } catch {
    return "the manifest is not JSON";
  }
  if (m.kind !== "page" && m.kind !== "design") return "kind must be page or design";
  if (typeof m.title !== "string" || m.title.trim() === "" || m.title.length > TITLE_MAX) return "title is required";
  // A team is picked once the link is there.
  if (m.access !== undefined && (!isShareAccess(m.access) || m.access === "team")) return "access is malformed";
  if (!Array.isArray(m.files) || m.files.length === 0 || m.files.length > SHARE_FILES_MAX) return "files is malformed";
  const files: ShareFile[] = [];
  const paths = new Set<string>();
  let at = 0;
  for (const f of m.files as unknown[]) {
    const { path, size } = (f ?? {}) as Record<string, unknown>;
    if (!safePath(path) || paths.has(path) || !whole(size, 0, SHARE_BYTES_MAX)) return "files is malformed";
    paths.add(path);
    files.push({ path, at, size });
    at += size;
  }
  const bytes = body.subarray(end + 1);
  if (at !== bytes.byteLength || at > SHARE_BYTES_MAX) return "the files do not have the sizes the manifest says";
  const screens: ShareScreen[] = [];
  if (m.kind === "page") {
    if (!paths.has("index.html")) return "a page needs an index.html";
  } else {
    if (!Array.isArray(m.screens) || m.screens.length === 0 || m.screens.length > SCREENS_MAX) return "screens is malformed";
    for (const s of m.screens as unknown[]) {
      const { file, name, x, y, width, height } = (s ?? {}) as Record<string, unknown>;
      if (typeof file !== "string" || !paths.has(file) || typeof name !== "string" || name.length > TITLE_MAX) return "screens is malformed";
      if (!whole(x, -PLACE_MAX, PLACE_MAX) || !whole(y, -PLACE_MAX, PLACE_MAX) || !whole(width, 1, SIZE_MAX) || !whole(height, 1, SIZE_MAX)) return "screens is malformed";
      screens.push({ file, name, x, y, width, height });
    }
  }
  return { kind: m.kind, title: m.title.trim(), access: m.access ?? "account", screens, files, bytes };
};

/** The whole body, or null once it passes what a share may hold (whatever its length header says). */
const readBody = async (request: Request): Promise<Uint8Array | null> => {
  const max = SHARE_BYTES_MAX + MANIFEST_MAX;
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  const reader = request.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all;
};

/**
 * Who shares: a Mac by its account, or a person's own cloud host in its owner's name. Not a team's:
 * its members would share in one of them's name.
 */
const sharerOf = async (ctx: Ctx): Promise<{ sub: string } | null> => {
  const host = await hostByToken(ctx);
  if (host !== null) return host.owner_kind === "account" ? { sub: host.owner_id } : null;
  const who = await bearer(ctx);
  return who === null || who.clientId !== DESKTOP_CLIENT ? null : { sub: who.sub };
};

export const sharesRoute = async (ctx: Ctx): Promise<Response> => {
  const { method } = ctx.request;
  const id = /^\/shares\/([^/]+)$/.exec(ctx.url.pathname)?.[1];
  const creates = ctx.url.pathname === "/shares" && method === "POST";
  if (!creates && !(id !== undefined && SHARE_ID.test(id) && ["GET", "PUT", "PATCH", "DELETE"].includes(method))) return notFound();
  const who = await sharerOf(ctx);
  if (who === null) return unauthorized();
  const store = sharing(ctx);
  if (store === null) return refused(503, "unavailable", "sharing is not set up on this server");
  const limiter = ctx.env.SHARE_LIMITER;
  if (method !== "GET" && limiter !== undefined && !(await limiter.limit({ key: `share:${who.sub}` })).success) return refused(429, "temporarily_unavailable", "too many requests");

  const old = id === undefined ? null : await shareRow(ctx, id);
  if (id !== undefined && old === null) return notFound();
  if (old !== null && old.account_id !== who.sub) return refused(403, "forbidden", "another account made this link");

  if (method === "GET" && old !== null) return accessView(ctx, old);
  if (method === "PATCH" && old !== null) return changeAccess(ctx, old, `${store.origin}/${old.id}`);
  if (method === "DELETE" && old !== null) {
    // The row first: from here on the link is dead, whatever becomes of the object.
    await ctx.env.DB.batch([ctx.env.DB.prepare("DELETE FROM share_people WHERE share_id = ?").bind(old.id), ctx.env.DB.prepare("DELETE FROM shares WHERE id = ?").bind(old.id)]);
    await store.bucket.delete(old.object_key);
    return json(200, { ok: true });
  }

  const body = await readBody(ctx.request);
  if (body === null) return refused(413, "too_large", "the artifact is too large to share");
  const upload = parseUpload(body);
  if (typeof upload === "string") return refused(400, "invalid_request", upload);
  const held = await ctx.env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM shares WHERE account_id = ? AND id <> ?")
    .bind(who.sub, id ?? "")
    .first<{ n: number; bytes: number }>();
  if ((held?.n ?? 0) >= SHARES_PER_ACCOUNT || (held?.bytes ?? 0) + upload.bytes.byteLength > ACCOUNT_BYTES_MAX) {
    return refused(409, "full", "this account shares as much as it may");
  }

  const shareId = id ?? randomToken(16);
  const key = `${shareId}/${randomToken(16)}`;
  await store.bucket.put(key, upload.bytes);
  try {
    const values = [upload.kind, upload.title, JSON.stringify(upload.screens), JSON.stringify(upload.files), key, upload.bytes.byteLength, ctx.nowS];
    const saved =
      old === null
        ? await ctx.env.DB.prepare(
            "INSERT INTO shares (kind, title, screens_json, files_json, object_key, bytes, updated_at, created_at, id, account_id, access) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
            .bind(...values, ctx.nowS, shareId, who.sub, upload.access)
            .run()
        : // Only over the object this request read: of two at once, one wins and the other cleans up after itself.
          await ctx.env.DB.prepare("UPDATE shares SET kind = ?, title = ?, screens_json = ?, files_json = ?, object_key = ?, bytes = ?, updated_at = ? WHERE id = ? AND object_key = ?")
            .bind(...values, shareId, old.object_key)
            .run();
    if (saved.meta.changes !== 1) {
      await store.bucket.delete(key);
      return refused(409, "conflict", "the link changed meanwhile; try again");
    }
  } catch (error) {
    await store.bucket.delete(key).catch(() => undefined);
    throw error;
  }
  if (old !== null) await store.bucket.delete(old.object_key).catch(() => undefined);
  return json(200, { id: shareId, url: `${store.origin}/${shareId}` });
};
