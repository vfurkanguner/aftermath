import type { Ctx } from "../context.js";
import type { D1Database } from "../env.js";
import { escapeHtml, json, page } from "../http.js";
import { b64url, randomToken, sameString } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { ORG_LOGO_MAX_BYTES, orgLogoDataUrl, orgLogoProblem, type OrgLogoType } from "../../../../packages/contracts/src/org-logo.js";
import { consentLines, decodePermissions, encodePermissions, expandRole, type Permission } from "../../../../packages/contracts/src/team-permissions.js";
import { allows, badRequest, permissionsIn, roleOf } from "./access.js";
import { manager, MEMBERS_PER_TEAM } from "./teams.js";

/*
 * UI v3 (P8c): an organization's logo and its invite link.
 *
 * Logo: `PUT /cloud/teams/<id>/logo` `{ type, data }` (base64; PNG, JPEG or WebP, at most 64 KiB,
 * its bytes checked against its type: `org-logo.ts`) and `DELETE` the same path, by a member manager.
 * Every member sees it as `logo` (a data URL) in `GET /cloud/teams`.
 *
 * Invite link: `POST /cloud/teams/<id>/invite-link` `{ role?: "member" | "viewer", days?: 1 | 7 | 30 }`
 * makes the team's one link (revoking the last), `DELETE` revokes it; member managers see it as
 * `inviteLink` in `GET /cloud/teams`. A signed-in account reads what a link gives with
 * `GET /cloud/invites/link/<token>` (the consent words) and joins with `POST …/accept`: it becomes a
 * member with the link's permissions, no projects. A link gives only what its maker may still give
 * when it is used. `GET /join/<token>` is the page the link opens in a browser: it says to paste the
 * link into Aftermath. The link's secret is an HMAC of its id, never stored.
 */

const TEAM = "([A-Za-z0-9_-]{8,64})";
const LOGO_PATH = new RegExp(`^/cloud/teams/${TEAM}/logo$`);
const LINK_PATH = new RegExp(`^/cloud/teams/${TEAM}/invite-link$`);
/** `<linkId>.<mac>`: the id names the row, the MAC proves the link was made here. */
export const LINK_TOKEN = /^(l-[A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{16,64})$/;
const USE_PATH = /^\/cloud\/invites\/link\/([A-Za-z0-9_.-]{1,160})(\/accept)?$/;
export const JOIN_PAGE_PATH = /^\/join\/([A-Za-z0-9_.-]{1,160})$/;

export const LINK_ROLES = ["member", "viewer"] as const;
export const LINK_DAYS = [1, 7, 30] as const;
export const DEFAULT_LINK_DAYS = 7;
const DAY_S = 24 * 60 * 60;
/** A logo body: 64 KiB as base64 plus the JSON around it. */
const LOGO_BODY_MAX = Math.ceil(ORG_LOGO_MAX_BYTES / 3) * 4 + 1024;

interface LinkRow {
  id: string;
  team_id: string;
  permissions: string;
  created_by: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  uses: number;
}

const noContent = (): Response => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
const notFound = (): Response => json(404, { error: "not_found" });
const linksOff = (): Response => json(503, { error: "invite_links_not_set_up", error_description: "Invite links are not set up on this server." });
const linkGone = (): Response => json(410, { error: "link_expired", error_description: "This invite link expired or was turned off. Ask the organization for a new one." });

const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

/** The HMAC key for links: derived from the signing key (a rotation retires every link), or null. */
const linkKey = (signingKey: string | undefined): Promise<CryptoKey> | null => {
  if (signingKey === undefined || signingKey.trim() === "") return null;
  let key = keys.get(signingKey);
  if (key === undefined) {
    key = crypto.subtle
      .digest("SHA-256", encoder.encode(`aftermath-invite-link\u0000${signingKey}`))
      .then((raw) => crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]));
    keys.set(signingKey, key);
  }
  return key;
};

const macOf = async (key: CryptoKey, linkId: string): Promise<string> =>
  b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(linkId))).slice(0, 32);

/** A link's token, or null when links are not set up. */
export const linkToken = async (ctx: Ctx, linkId: string): Promise<string | null> => {
  const key = linkKey(ctx.env.SIGNING_KEY);
  return key === null ? null : `${linkId}.${await macOf(await key, linkId)}`;
};

export const linkUrl = (ctx: Ctx, token: string): string => `${ctx.url.origin}/join/${token}`;

/** The link a token names when its MAC is right; null otherwise (a forged or mistyped token). */
const linkFor = async (ctx: Ctx, token: string): Promise<LinkRow | null> => {
  const m = LINK_TOKEN.exec(token);
  const key = linkKey(ctx.env.SIGNING_KEY);
  if (m === null || key === null) return null;
  if (!sameString(await macOf(await key, m[1]!), m[2]!)) return null;
  return ctx.env.DB.prepare("SELECT * FROM team_invite_links WHERE id = ?").bind(m[1]).first<LinkRow>();
};

const live = (row: LinkRow, nowS: number): boolean => row.revoked_at === null && row.expires_at > nowS;

/** The team's live link as its member managers see it, or null. */
export const inviteLinkView = async (ctx: Ctx, db: D1Database, teamId: string) => {
  const row = await db
    .prepare("SELECT * FROM team_invite_links WHERE team_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .bind(teamId, ctx.nowS)
    .first<LinkRow>();
  if (row === null) return null;
  const token = await linkToken(ctx, row.id);
  if (token === null) return null;
  return { url: linkUrl(ctx, token), role: roleOf(decodePermissions(row.permissions)), createdAt: row.created_at, expiresAt: row.expires_at, uses: row.uses };
};

/** The team's logo as a data URL, or null. */
export const logoView = (row: { logo_type: string | null; logo_data: string | null }): string | null =>
  row.logo_type === null || row.logo_data === null ? null : orgLogoDataUrl(row.logo_type as OrgLogoType, row.logo_data);

const readLogoBody = async (ctx: Ctx): Promise<Record<string, unknown> | Response> => {
  const text = await ctx.request.text().catch(() => "");
  if (text.length > LOGO_BODY_MAX) return json(413, { error: "logo_too_large", error_description: "A logo is at most 64 KB." });
  try {
    const body = JSON.parse(text) as unknown;
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // falls through
  }
  return badRequest("send a JSON object");
};

/** `PUT` / `DELETE /cloud/teams/<id>/logo`. */
export const logoRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = LOGO_PATH.exec(ctx.url.pathname);
  const method = ctx.request.method;
  if (match === null || (method !== "PUT" && method !== "DELETE")) return null;
  const teamId = match[1]!;
  const auth = await manager(ctx, teamId);
  if (auth instanceof Response) return auth;
  const db = ctx.env.DB;
  if (method === "DELETE") {
    await db.prepare("UPDATE teams SET logo_type = NULL, logo_data = NULL WHERE id = ?").bind(teamId).run();
    return noContent();
  }
  const body = await readLogoBody(ctx);
  if (body instanceof Response) return body;
  const problem = orgLogoProblem(body.type, body.data);
  if (problem !== null) return json(400, { error: "logo_invalid", error_description: problem });
  await db.prepare("UPDATE teams SET logo_type = ?, logo_data = ? WHERE id = ?").bind(body.type, body.data, teamId).run();
  return json(200, { logo: orgLogoDataUrl(body.type as OrgLogoType, body.data as string) });
};

/** `POST` / `DELETE /cloud/teams/<id>/invite-link`. */
export const inviteLinkRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = LINK_PATH.exec(ctx.url.pathname);
  const method = ctx.request.method;
  if (match === null || (method !== "POST" && method !== "DELETE")) return null;
  const teamId = match[1]!;
  const auth = await manager(ctx, teamId);
  if (auth instanceof Response) return auth;
  const db = ctx.env.DB;
  const revoke = db.prepare("UPDATE team_invite_links SET revoked_at = ? WHERE team_id = ? AND revoked_at IS NULL").bind(ctx.nowS, teamId);
  if (method === "DELETE") {
    await revoke.run();
    return noContent();
  }
  if (linkKey(ctx.env.SIGNING_KEY) === null) return linksOff();
  let body: Record<string, unknown> = {};
  const text = await ctx.request.text().catch(() => "");
  if (text.trim() !== "") {
    if (text.length > 1024) return badRequest("body too large");
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return badRequest("send a JSON object");
      body = parsed as Record<string, unknown>;
    } catch {
      return badRequest("send a JSON object");
    }
  }
  const role = body.role ?? "member";
  if (!(LINK_ROLES as readonly unknown[]).includes(role)) return badRequest(`role is one of: ${LINK_ROLES.join(", ")}`);
  const days = body.days ?? DEFAULT_LINK_DAYS;
  if (!(LINK_DAYS as readonly unknown[]).includes(days)) return badRequest(`days is one of: ${LINK_DAYS.join(", ")}`);
  const permissions = expandRole(role as (typeof LINK_ROLES)[number]);
  if (!permissions.every((p) => auth.mine.includes(p))) return json(403, { error: "forbidden", error_description: "you can only give permissions you hold" });
  const id = `l-${randomToken(12)}`;
  await db.batch([
    revoke,
    db
      .prepare("INSERT INTO team_invite_links (id, team_id, permissions, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, teamId, encodePermissions(permissions), auth.sub, ctx.nowS, ctx.nowS + (days as number) * DAY_S),
  ]);
  return json(201, { inviteLink: await inviteLinkView(ctx, db, teamId) });
};

/** What a link gives now: its maker's permissions narrowed to what they may still give, or null. */
const stillGives = async (db: D1Database, row: LinkRow): Promise<Permission[] | null> => {
  const maker = await permissionsIn(db, row.created_by, { kind: "team", id: row.team_id });
  if (maker === null || !allows(maker, "members")) return null;
  const permissions = decodePermissions(row.permissions).filter((p) => maker.includes(p));
  return permissions.length === 0 ? null : permissions;
};

/** `GET /cloud/invites/link/<token>` (what joining gives) and `POST …/accept` (join). */
export const useLinkRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = USE_PATH.exec(ctx.url.pathname);
  const method = ctx.request.method;
  if (match === null) return null;
  const accepting = match[2] === "/accept";
  if (accepting ? method !== "POST" : method !== "GET") return null;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const db = ctx.env.DB;
  const row = await linkFor(ctx, match[1]!);
  if (row === null) return notFound();
  if (!live(row, ctx.nowS)) return linkGone();
  const permissions = await stillGives(db, row);
  if (permissions === null) return linkGone();
  const team = await db.prepare("SELECT name, logo_type, logo_data FROM teams WHERE id = ?").bind(row.team_id).first<{ name: string; logo_type: string | null; logo_data: string | null }>();
  if (team === null) return notFound();
  const current = await permissionsIn(db, who.sub, { kind: "team", id: row.team_id });
  if (!accepting) {
    const logo = logoView(team);
    return json(200, {
      teamId: row.team_id,
      name: team.name,
      ...(logo === null ? {} : { logo }),
      role: roleOf(permissions),
      permissions,
      expiresAt: row.expires_at,
      member: current !== null,
      consent: consentLines(permissions, []),
    });
  }
  if (current !== null) return json(409, { error: "already_member" });
  // The same cap as invites: members plus pending invites.
  const members =
    (
      await db
        .prepare("SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = ?) + (SELECT COUNT(*) FROM team_invites WHERE team_id = ? AND status = 'pending') AS n")
        .bind(row.team_id, row.team_id)
        .first<{ n: number }>()
    )?.n ?? 0;
  if (members >= MEMBERS_PER_TEAM) return json(409, { error: "too_many_members" });
  await db.batch([
    db
      .prepare("INSERT INTO team_members (team_id, account_id, permissions, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (team_id, account_id) DO NOTHING")
      .bind(row.team_id, who.sub, encodePermissions(permissions), ctx.nowS),
    db.prepare("UPDATE team_invite_links SET uses = uses + 1 WHERE id = ?").bind(row.id),
  ]);
  return json(200, { member: { teamId: row.team_id, accountId: who.sub, role: roleOf(permissions), permissions, projects: [] } });
};

/** The app's own link for a token (`aftermath://join/<token>`): the desktop app asks before it joins. */
export const appJoinLink = (token: string): string => `aftermath://join/${token}`;

/**
 * `GET /join/<token>`: what a link opens in a browser. It reads nothing and names no team. A shaped
 * token gets "Open in Aftermath" (the app's own link: the app shows what joining gives and joins
 * only when asked), with pasting the address into Settings as the fallback.
 */
export const joinPage = (ctx: Ctx): Response | null => {
  const match = JOIN_PAGE_PATH.exec(ctx.url.pathname);
  if (match === null || ctx.request.method !== "GET") return null;
  const shaped = LINK_TOKEN.test(match[1]!);
  return page(shaped ? 200 : 404, {
    title: shaped ? "Join an organization on Aftermath" : "This isn't an invite link",
    lead: shaped
      ? "Open the link in Aftermath. You see what joining allows before you join."
      : "Check the link you were sent, or ask the organization for a new one.",
    // The token is only ever the shape LINK_TOKEN allows (letters, digits, `-`, `_`, one `.`); escaped anyway.
    ...(shaped
      ? {
          body: `<a class="btn btn-solid" data-testid="join-open-app" href="${escapeHtml(appJoinLink(match[1]!))}"><span>Open in Aftermath</span></a>`,
          next: "Nothing opens? In Aftermath, go to Settings › Organization, choose Join with a link and paste this page's address.",
        }
      : {}),
    icon: shaped ? "mark" : "alert",
    note: `Don't have Aftermath yet? Get it at <a href="https://getaftermath.co">${escapeHtml("getaftermath.co")}</a>`,
  });
};
