import { normalizeEmail } from "../accounts.js";
import type { Ctx } from "../context.js";
import { emailHtml, emailList, emailParagraph } from "../brand.js";
import { EMAIL_MAX, EMAIL_SHAPE, sender } from "../email.js";
import type { D1Database } from "../env.js";
import { offered } from "../env.js";
import { escapeHtml, json } from "../http.js";
import { randomToken } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import {
  consentLines,
  decodePermissions,
  encodePermissions,
  expandRole,
  isPermission,
  normalizePermissions,
  type Permission,
  ROLE_PRESETS,
  type RolePreset,
} from "../../../../packages/contracts/src/team-permissions.js";
import { allows, badRequest, forbidden, isFullOwner, permissionsIn, readBody, roleOf, validName } from "./access.js";
import { inviteLinkView, logoView } from "./team-extras.js";

/*
 * Teams (Cloud 3, grown in Cloud 4: spec "UX decisions" 4). Create one (its creator holds every
 * permission), list yours, invite by email (or by account id), resend or withdraw an invite, accept
 * or decline one, change what a member may do and on which projects, remove a member.
 *
 * Permissions, never roles: a request may name a preset (`role`), which is expanded here and stored
 * as permissions, or the permissions themselves. Nobody joins without consent: an invite is not a
 * membership; the invitee sees what accepting allows (`consent`, the same words the app shows) for
 * the projects chosen, and only accepting makes them a member, admitted by the team's hosts to those
 * projects only (`team_grants`). A member manager gives only permissions they hold themselves and
 * changes only members who hold no more than they do; a team keeps at least one owner (a member
 * holding every permission).
 */

const TEAM = "([A-Za-z0-9_-]{8,64})";
const MEMBER_PATH = new RegExp(`^/cloud/teams/${TEAM}/members/([A-Za-z0-9_-]{1,128})$`);
const JOIN_PATH = new RegExp(`^/cloud/teams/${TEAM}/join$`);
const TEAM_INVITES_PATH = new RegExp(`^/cloud/teams/${TEAM}/invites$`);
const TEAM_INVITE_PATH = new RegExp(`^/cloud/teams/${TEAM}/invites/(i-[A-Za-z0-9_-]{8,64})(/resend)?$`);
const MY_INVITE_PATH = /^\/cloud\/invites\/(i-[A-Za-z0-9_-]{8,64})\/(accept|decline)$/;
const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const TEAMS_PER_ACCOUNT = 10;
export const MEMBERS_PER_TEAM = 100;
export const PROJECTS_PER_GRANT = 100;
/** An invite email is sent at most this many times, and not again within `RESEND_GAP_S`. */
export const INVITE_SENDS_MAX = 5;
export const RESEND_GAP_S = 60;
/**
 * Invite emails, however they come about (new invites, resends, invites withdrawn and made again),
 * per `INVITE_EMAIL_WINDOW_S`: to one address, at most `INVITE_EMAILS_PER_ADDRESS` from one team
 * and as many from one sending account (whatever teams it makes); from one team at most
 * `INVITE_EMAILS_PER_TEAM`; from one account at most `INVITE_EMAILS_PER_SENDER`. Every email sent is
 * counted in `team_invite_emails`, which a withdrawal does not touch. The address limit is never
 * global: a stranger's invites to an address cannot block a real team's.
 */
export const INVITE_EMAILS_PER_ADDRESS = 5;
export const INVITE_EMAILS_PER_TEAM = 50;
export const INVITE_EMAILS_PER_SENDER = 100;
export const INVITE_EMAIL_WINDOW_S = 24 * 60 * 60;

/** True when one more invite email to `email` from `teamId`, sent by `sender`, stays within the limits. */
const mayEmail = async (db: D1Database, teamId: string, sender: string, email: string, nowS: number): Promise<boolean> => {
  const since = nowS - INVITE_EMAIL_WINDOW_S;
  const counts = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM team_invite_emails WHERE email = ? AND team_id = ? AND sent_at > ?) AS teamAddress,
              (SELECT COUNT(*) FROM team_invite_emails WHERE email = ? AND sent_by = ? AND sent_at > ?) AS senderAddress,
              (SELECT COUNT(*) FROM team_invite_emails WHERE team_id = ? AND sent_at > ?) AS team,
              (SELECT COUNT(*) FROM team_invite_emails WHERE sent_by = ? AND sent_at > ?) AS sender`,
    )
    .bind(email, teamId, since, email, sender, since, teamId, since, sender, since)
    .first<{ teamAddress: number; senderAddress: number; team: number; sender: number }>();
  return (
    (counts?.teamAddress ?? 0) < INVITE_EMAILS_PER_ADDRESS &&
    (counts?.senderAddress ?? 0) < INVITE_EMAILS_PER_ADDRESS &&
    (counts?.team ?? 0) < INVITE_EMAILS_PER_TEAM &&
    (counts?.sender ?? 0) < INVITE_EMAILS_PER_SENDER
  );
};

const tooManyEmails = (): Response =>
  json(429, { error: "too_many_invite_emails", error_description: "Too many invite emails were sent to this address or from this team today. Try again tomorrow." });

interface ProjectRef {
  hostId: string;
  projectId: string;
  name: string;
}

interface InviteRow {
  id: string;
  team_id: string;
  email: string;
  account_id: string | null;
  permissions: string;
  projects_json: string;
  status: "pending" | "accepted" | "declined" | "withdrawn";
  invited_by: string;
  created_at: number;
  sent_at: number | null;
  sends: number;
  decided_at: number | null;
  by_email: number;
}

const noContent = (): Response => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
const notFound = (): Response => json(404, { error: "not_found" });
const lastOwner = (): Response => json(409, { error: "last_owner", error_description: "A team keeps at least one owner." });

const projectsOf = (row: { projects_json: string }): ProjectRef[] => {
  try {
    const parsed = JSON.parse(row.projects_json) as unknown;
    return Array.isArray(parsed) ? (parsed as ProjectRef[]) : [];
  } catch {
    return [];
  }
};

/**
 * What a request asks a person may do: `permissions` (a list), else `role` (a preset, expanded
 * here), else `fallback`. A string on error.
 */
const requestedPermissions = (body: Record<string, unknown>, fallback?: Permission[]): Permission[] | string => {
  if (body.permissions !== undefined) {
    if (!Array.isArray(body.permissions)) return "permissions is a list";
    if (!body.permissions.every(isPermission)) return "permissions has an unknown entry";
    return normalizePermissions(body.permissions);
  }
  if (body.role !== undefined) {
    if (!ROLE_PRESETS.includes(body.role as RolePreset)) return `role is one of: ${ROLE_PRESETS.join(", ")}`;
    return expandRole(body.role as RolePreset);
  }
  return fallback ?? "role or permissions is required";
};

/** The projects (`hostId\u0000projectId`) a caller may give: null for an owner (every project). */
const ownProjects = async (db: D1Database, teamId: string, caller: { sub: string; mine: Permission[] }): Promise<Set<string> | null> =>
  isFullOwner(caller.mine)
    ? null
    : new Set(
        (
          await db.prepare("SELECT host_id, project_id FROM team_grants WHERE team_id = ? AND account_id = ?").bind(teamId, caller.sub).all<{ host_id: string; project_id: string }>()
        ).results.map((r) => `${r.host_id}\u0000${r.project_id}`),
      );

/**
 * The projects a request names, each of one of the team's hosts and, unless the caller is an owner
 * (every permission: every project), one the caller was given itself; a string on error, or a
 * Response (403) for a project the caller may not give.
 */
const requestedProjects = async (
  db: D1Database,
  teamId: string,
  value: unknown,
  caller: { sub: string; mine: Permission[] },
): Promise<ProjectRef[] | string | Response> => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > PROJECTS_PER_GRANT) return `projects is a list (up to ${PROJECTS_PER_GRANT})`;
  const { results } = await db.prepare("SELECT id FROM cloud_hosts WHERE owner_kind = 'team' AND owner_id = ?").bind(teamId).all<{ id: string }>();
  const hosts = new Set(results.map((r) => r.id));
  const own = await ownProjects(db, teamId, caller);
  const seen = new Set<string>();
  const out: ProjectRef[] = [];
  for (const p of value as unknown[]) {
    const v = p as Record<string, unknown> | null;
    if (v === null || typeof v !== "object" || typeof v.hostId !== "string" || typeof v.projectId !== "string" || !PROJECT_ID.test(v.projectId)) {
      return "projects entries are { hostId, projectId, name }";
    }
    if (!hosts.has(v.hostId)) return "projects name a host that is not the team's";
    if (!validName(v.name)) return "projects entries need a name (up to 100 characters)";
    const key = `${v.hostId}\u0000${v.projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (own !== null && !own.has(key)) return forbidden("you can only give projects you were given");
    out.push({ hostId: v.hostId, projectId: v.projectId, name: (v.name as string).trim() });
  }
  return out;
};

/** The caller as a member manager of the team: their permissions, or a response. */
export const manager = async (ctx: Ctx, teamId: string): Promise<{ sub: string; mine: Permission[] } | Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const mine = await permissionsIn(ctx.env.DB, who.sub, { kind: "team", id: teamId });
  if (mine === null) return notFound();
  if (!allows(mine, "members")) return forbidden("managing the team's members needs the members permission");
  return { sub: who.sub, mine };
};

/** The caller, when `accountId` is their own and they are a member: leaving needs no permission. */
const leaver = async (ctx: Ctx, teamId: string, accountId: string) => {
  const who = await bearer(ctx);
  if (who === null || who.sub !== accountId) return null;
  const mine = await permissionsIn(ctx.env.DB, who.sub, { kind: "team", id: teamId });
  return mine === null ? null : { sub: who.sub, mine };
};

const within = (theirs: readonly Permission[], mine: readonly Permission[]): boolean => theirs.every((p) => mine.includes(p));

const fullOwners = async (db: D1Database, teamId: string): Promise<number> => {
  const { results } = await db.prepare("SELECT permissions FROM team_members WHERE team_id = ?").bind(teamId).all<{ permissions: string }>();
  return results.filter((r) => isFullOwner(decodePermissions(r.permissions))).length;
};

const memberCount = async (db: D1Database, teamId: string): Promise<number> =>
  (
    await db
      .prepare("SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = ?) + (SELECT COUNT(*) FROM team_invites WHERE team_id = ? AND status = 'pending') AS n")
      .bind(teamId, teamId)
      .first<{ n: number }>()
  )?.n ?? 0;

/**
 * Replaces a member's project grants with `projects`. `scope` (a manager who is not an owner: the
 * projects they hold) limits what is replaced: grants outside it, which that manager could never
 * give, are kept.
 */
const grantStatements = (db: D1Database, teamId: string, accountId: string, projects: ProjectRef[], nowS: number, scope: Set<string> | null = null) => [
  ...(scope === null
    ? [db.prepare("DELETE FROM team_grants WHERE team_id = ? AND account_id = ?").bind(teamId, accountId)]
    : [...scope].map((key) => {
        const [hostId, projectId] = key.split("\u0000") as [string, string];
        return db.prepare("DELETE FROM team_grants WHERE team_id = ? AND account_id = ? AND host_id = ? AND project_id = ?").bind(teamId, accountId, hostId, projectId);
      })),
  ...projects.map((p) =>
    db
      .prepare("INSERT INTO team_grants (team_id, account_id, host_id, project_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(teamId, accountId, p.hostId, p.projectId, p.name, nowS),
  ),
];

/** An invite as its team's member managers see it. The email only when they typed it. */
const sentView = (row: InviteRow) => {
  const permissions = decodePermissions(row.permissions);
  return {
    inviteId: row.id,
    email: row.by_email === 1 ? row.email : null,
    accountId: row.by_email === 1 ? null : row.account_id,
    role: roleOf(permissions),
    permissions,
    projects: projectsOf(row),
    status: row.status,
    createdAt: row.created_at,
    sentAt: row.sent_at,
    sends: row.sends,
  };
};

/** An invite as the invitee sees it, with the consent screen's words. */
const receivedView = (row: InviteRow & { team_name: string; inviter_email: string | null }) => {
  const permissions = decodePermissions(row.permissions);
  const projects = projectsOf(row);
  return {
    inviteId: row.id,
    teamId: row.team_id,
    name: row.team_name,
    role: roleOf(permissions),
    permissions,
    projects,
    invitedBy: row.inviter_email,
    consent: consentLines(permissions, projects.map((p) => p.name)),
  };
};

const verifiedEmail = async (db: D1Database, accountId: string): Promise<string | null> => {
  const row = await db.prepare("SELECT email, email_verified FROM accounts WHERE id = ?").bind(accountId).first<{ email: string | null; email_verified: number }>();
  return row?.email && row.email_verified === 1 ? normalizeEmail(row.email) : null;
};

/** Invites waiting for `accountId`: sent to its verified email, or to it by id. */
const invitesFor = async (db: D1Database, accountId: string) => {
  const email = await verifiedEmail(db, accountId);
  const { results } = await db
    .prepare(
      `SELECT i.*, t.name AS team_name, a.email AS inviter_email FROM team_invites i JOIN teams t ON t.id = i.team_id
       LEFT JOIN accounts a ON a.id = i.invited_by
       WHERE i.status = 'pending' AND ((i.by_email = 1 AND i.email = ?) OR (i.by_email = 0 AND i.account_id = ?)) ORDER BY i.created_at`,
    )
    .bind(email ?? "\u0000", accountId)
    .all<InviteRow & { team_name: string; inviter_email: string | null }>();
  return results;
};

export const listTeams = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const db = ctx.env.DB;
  const { results } = await db
    .prepare("SELECT t.id, t.name, t.logo_type, t.logo_data, m.permissions FROM teams t JOIN team_members m ON m.team_id = t.id WHERE m.account_id = ? ORDER BY t.created_at")
    .bind(who.sub)
    .all<{ id: string; name: string; logo_type: string | null; logo_data: string | null; permissions: string }>();
  const teams = await Promise.all(
    results.map(async (t) => {
      const mine = decodePermissions(t.permissions);
      const members = await db
        .prepare("SELECT m.account_id, m.permissions, a.email FROM team_members m JOIN accounts a ON a.id = m.account_id WHERE m.team_id = ? ORDER BY m.created_at, m.rowid")
        .bind(t.id)
        .all<{ account_id: string; permissions: string; email: string | null }>();
      const grants = await db
        .prepare("SELECT account_id, host_id, project_id, name FROM team_grants WHERE team_id = ? ORDER BY name, project_id")
        .bind(t.id)
        .all<{ account_id: string; host_id: string; project_id: string; name: string }>();
      const sent = allows(mine, "members")
        ? (await db.prepare("SELECT * FROM team_invites WHERE team_id = ? AND status != 'withdrawn' ORDER BY created_at").bind(t.id).all<InviteRow>()).results
        : [];
      const logo = logoView(t);
      // The invite link (P8c): member managers only, like the invites the team sent.
      const inviteLink = allows(mine, "members") ? await inviteLinkView(ctx, db, t.id) : null;
      return {
        teamId: t.id,
        name: t.name,
        ...(logo === null ? {} : { logo }),
        ...(inviteLink === null ? {} : { inviteLink }),
        role: roleOf(mine),
        permissions: mine,
        members: members.results.map((m) => {
          const permissions = decodePermissions(m.permissions);
          return {
            accountId: m.account_id,
            email: m.email,
            role: roleOf(permissions),
            permissions,
            projects: grants.results.filter((g) => g.account_id === m.account_id).map((g) => ({ hostId: g.host_id, projectId: g.project_id, name: g.name })),
          };
        }),
        // Invites the team sent (member managers only): pending, accepted and declined.
        invites: sent.map(sentView),
      };
    }),
  );
  const invites = (await invitesFor(db, who.sub)).map(receivedView);
  return json(200, { teams, invites });
};

export const createTeam = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (!validName(body.name)) return badRequest("name is required (up to 100 characters)");
  const db = ctx.env.DB;
  const { results } = await db.prepare("SELECT permissions FROM team_members WHERE account_id = ?").bind(who.sub).all<{ permissions: string }>();
  if (results.filter((r) => isFullOwner(decodePermissions(r.permissions))).length >= TEAMS_PER_ACCOUNT) return json(409, { error: "too_many_teams" });
  const id = `t-${randomToken(12)}`;
  const all = encodePermissions(expandRole("owner"));
  await db.batch([
    db.prepare("INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)").bind(id, (body.name as string).trim(), ctx.nowS),
    db.prepare("INSERT INTO team_members (team_id, account_id, permissions, created_at) VALUES (?, ?, ?, ?)").bind(id, who.sub, all, ctx.nowS),
  ]);
  return json(201, { team: { teamId: id, name: (body.name as string).trim(), role: "owner", permissions: expandRole("owner") } });
};

/** The invite email: the consent ("you can" / "you cannot") as a branded HTML part and the same words as plain text. */
export const inviteEmail = (by: string, teamName: string, to: string, can: string[], cannot: string[]): { text: string; html: string } => {
  const how = `To accept or decline, open Aftermath and sign in with ${to}. Nothing happens until you accept.`;
  const get = "Don't have Aftermath yet? Get it at https://getaftermath.co";
  const footer = `If you do not know ${by}, ignore this email.`;
  const text =
    `Join ${teamName} on Aftermath\n\n${by} invited you to ${teamName} on Aftermath.\n\nIf you accept, you can:\n${can.map((l) => `- ${l}`).join("\n")}\n\nYou cannot:\n${cannot.map((l) => `- ${l}`).join("\n")}\n\n` +
    `${how}\n\n${get}\n\n${footer}\n`;
  const html = emailHtml({
    preheader: `${by} invited you to ${teamName}. Nothing happens until you accept.`,
    heading: `Join ${teamName} on Aftermath`,
    body:
      emailParagraph(`${escapeHtml(by)} invited you to <strong>${escapeHtml(teamName)}</strong> on Aftermath.`) +
      emailList("If you accept, you can:", can, "✓") +
      emailList("You cannot:", cannot, "✕") +
      emailParagraph(escapeHtml(how)),
    after: emailParagraph(`Don't have Aftermath yet? Get it at <a href="https://getaftermath.co" style="color:inherit">getaftermath.co</a>`, true),
    footer: escapeHtml(footer),
  });
  return { text, html };
};

/** Sends (or sends again) an invite's email. False when email is not set up or it failed. */
const sendInvite = async (ctx: Ctx, row: InviteRow, sentBy: string): Promise<boolean> => {
  if (!offered(ctx.env, "email") || row.by_email !== 1) return false;
  const team = await ctx.env.DB.prepare("SELECT name FROM teams WHERE id = ?").bind(row.team_id).first<{ name: string }>();
  const inviter = await ctx.env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(row.invited_by).first<{ email: string | null }>();
  const permissions = decodePermissions(row.permissions);
  const { allows: lines, doesNotAllow } = consentLines(permissions, projectsOf(row).map((p) => p.name));
  const teamName = team?.name ?? "a team";
  const by = inviter?.email ?? "Someone";
  const { text, html } = inviteEmail(by, teamName, row.email, lines, doesNotAllow);
  try {
    await ctx.env.EMAIL!.send({ to: row.email, from: sender(ctx.env.EMAIL_FROM!), subject: `${by} invited you to ${teamName} on Aftermath`, text, html });
  } catch {
    return false;
  }
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE team_invites SET sent_at = ?, sends = sends + 1 WHERE id = ?").bind(ctx.nowS, row.id),
    ctx.env.DB.prepare("INSERT INTO team_invite_emails (team_id, email, sent_by, sent_at) VALUES (?, ?, ?, ?)").bind(row.team_id, row.email, sentBy, ctx.nowS),
  ]);
  return true;
};

const inviteById = (db: D1Database, id: string) => db.prepare("SELECT * FROM team_invites WHERE id = ?").bind(id).first<InviteRow>();

/** `POST /cloud/teams/<id>/invites` `{ email, role | permissions, projects? }`. */
const createInvite = async (ctx: Ctx, teamId: string): Promise<Response> => {
  const auth = await manager(ctx, teamId);
  if (auth instanceof Response) return auth;
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const db = ctx.env.DB;
  const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
  if (email.length > EMAIL_MAX || !EMAIL_SHAPE.test(email)) return badRequest("email is not an email address");
  const permissions = requestedPermissions(body);
  if (typeof permissions === "string") return badRequest(permissions);
  if (permissions.length === 0) return badRequest("an invite gives at least one permission");
  if (!within(permissions, auth.mine)) return forbidden("you can only give permissions you hold");
  const projects = await requestedProjects(db, teamId, body.projects, auth);
  if (projects instanceof Response) return projects;
  if (typeof projects === "string") return badRequest(projects);
  const member = await db
    .prepare("SELECT m.account_id FROM team_members m JOIN accounts a ON a.id = m.account_id WHERE m.team_id = ? AND a.email = ? AND a.email_verified = 1")
    .bind(teamId, email)
    .first();
  if (member !== null) return json(409, { error: "already_member" });
  const pending = await db.prepare("SELECT id FROM team_invites WHERE team_id = ? AND email = ? AND status = 'pending' AND by_email = 1").bind(teamId, email).first<{ id: string }>();
  if (pending === null && (await memberCount(db, teamId)) >= MEMBERS_PER_TEAM) return json(409, { error: "too_many_members" });
  // A new invite sends an email: refused before anything is written once the limits are reached.
  if (pending === null && offered(ctx.env, "email") && !(await mayEmail(db, teamId, auth.sub, email, ctx.nowS))) return tooManyEmails();
  const id = pending?.id ?? `i-${randomToken(12)}`;
  if (pending === null) {
    await db
      .prepare(
        `INSERT INTO team_invites (id, team_id, email, permissions, projects_json, status, invited_by, created_at, by_email)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, 1)`,
      )
      .bind(id, teamId, email, encodePermissions(permissions), JSON.stringify(projects), auth.sub, ctx.nowS)
      .run();
  } else {
    // Inviting the same address again changes the pending invite (it is not sent twice).
    await db.prepare("UPDATE team_invites SET permissions = ?, projects_json = ?, invited_by = ? WHERE id = ?").bind(encodePermissions(permissions), JSON.stringify(projects), auth.sub, id).run();
  }
  const row = (await inviteById(db, id))!;
  const sent = pending === null ? await sendInvite(ctx, row, auth.sub) : false;
  return json(pending === null ? 201 : 200, { invite: sentView((await inviteById(db, id))!), sent });
};

/** `POST /cloud/teams/<id>/invites/<inviteId>/resend` and `DELETE /cloud/teams/<id>/invites/<inviteId>` (withdraw). */
const inviteAction = async (ctx: Ctx, teamId: string, inviteId: string, resend: boolean): Promise<Response> => {
  const auth = await manager(ctx, teamId);
  if (auth instanceof Response) return auth;
  const db = ctx.env.DB;
  const row = await inviteById(db, inviteId);
  if (row === null || row.team_id !== teamId) return notFound();
  if (row.status !== "pending") return json(409, { error: "not_pending", status: row.status });
  if (!resend) {
    await db.prepare("UPDATE team_invites SET status = 'withdrawn', decided_at = ? WHERE id = ?").bind(ctx.nowS, inviteId).run();
    return noContent();
  }
  if (row.by_email !== 1) return badRequest("an invite by account id has no email to resend");
  if (row.sends >= INVITE_SENDS_MAX || (row.sent_at !== null && ctx.nowS - row.sent_at < RESEND_GAP_S)) return json(429, { error: "too_many_sends" });
  if (!(await mayEmail(db, teamId, auth.sub, row.email, ctx.nowS))) return tooManyEmails();
  if (!offered(ctx.env, "email")) return json(503, { error: "email_not_set_up" });
  const sent = await sendInvite(ctx, row, auth.sub);
  if (!sent) return json(502, { error: "email_not_sent" });
  return json(200, { invite: sentView((await inviteById(db, inviteId))!), sent });
};

/** Makes the invitee a member with the invite's permissions and projects. */
const accept = async (ctx: Ctx, row: InviteRow, accountId: string): Promise<Response> => {
  const db = ctx.env.DB;
  // Already a member (invited again, e.g. at an address verified later): accepting changes nothing,
  // so an invite can never lower a member, nor leave the team without an owner. Their access is
  // changed by a member manager, with its checks.
  const current = await permissionsIn(db, accountId, { kind: "team", id: row.team_id });
  if (current !== null) {
    await db.prepare("UPDATE team_invites SET status = 'accepted', account_id = ?, decided_at = ? WHERE id = ?").bind(accountId, ctx.nowS, row.id).run();
    return json(409, { error: "already_member", member: { teamId: row.team_id, accountId, role: roleOf(current), permissions: current } });
  }
  // An invite gives only what its inviter may give now, not what they could when they sent it: a
  // manager since lowered or removed, a project since taken from them, or a host no longer the
  // team's gives nothing. Whatever is left (never more than the invitee saw and consented to) is
  // given; an invite with nothing left to give is withdrawn.
  const inviter = await permissionsIn(db, row.invited_by, { kind: "team", id: row.team_id });
  const { results: hostRows } = await db.prepare("SELECT id FROM cloud_hosts WHERE owner_kind = 'team' AND owner_id = ?").bind(row.team_id).all<{ id: string }>();
  const hosts = new Set(hostRows.map((r) => r.id));
  const theirs = inviter !== null && allows(inviter, "members") ? await ownProjects(db, row.team_id, { sub: row.invited_by, mine: inviter }) : undefined;
  const permissions = theirs === undefined ? [] : decodePermissions(row.permissions).filter((p) => inviter!.includes(p));
  if (permissions.length === 0) {
    await db.prepare("UPDATE team_invites SET status = 'withdrawn', decided_at = ? WHERE id = ?").bind(ctx.nowS, row.id).run();
    return json(409, { error: "invite_stale", error_description: "Whoever invited you can no longer give this access. Ask the team for a new invite." });
  }
  const projects = projectsOf(row).filter((p) => hosts.has(p.hostId) && (theirs === null || theirs!.has(`${p.hostId}\u0000${p.projectId}`)));
  await db.batch([
    db
      .prepare(
        `INSERT INTO team_members (team_id, account_id, permissions, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (team_id, account_id) DO UPDATE SET permissions = excluded.permissions`,
      )
      .bind(row.team_id, accountId, encodePermissions(permissions), ctx.nowS),
    ...grantStatements(db, row.team_id, accountId, projects, ctx.nowS),
    db.prepare("UPDATE team_invites SET status = 'accepted', account_id = ?, decided_at = ? WHERE id = ?").bind(accountId, ctx.nowS, row.id),
  ]);
  return json(200, { member: { teamId: row.team_id, accountId, role: roleOf(permissions), permissions, projects } });
};

/** `POST /cloud/invites/<id>/accept` and `/decline`: the invitee decides. */
export const myInviteRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = MY_INVITE_PATH.exec(ctx.url.pathname);
  if (match === null || ctx.request.method !== "POST") return null;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const db = ctx.env.DB;
  const row = (await invitesFor(db, who.sub)).find((r) => r.id === match[1]);
  // Someone else's invite answers as one that does not exist.
  if (row === undefined) return notFound();
  if (match[2] === "accept") return accept(ctx, row, who.sub);
  await db.prepare("UPDATE team_invites SET status = 'declined', account_id = ?, decided_at = ? WHERE id = ?").bind(who.sub, ctx.nowS, row.id).run();
  return noContent();
};

/** `POST /cloud/teams/<id>/join` (Cloud 3's form): accepts the caller's pending invite to that team. */
export const joinRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = JOIN_PATH.exec(ctx.url.pathname);
  if (match === null || ctx.request.method !== "POST") return null;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const row = (await invitesFor(ctx.env.DB, who.sub)).find((r) => r.team_id === match[1]);
  if (row === undefined) return notFound();
  return accept(ctx, row, who.sub);
};

/** `POST /cloud/teams/<id>/invites`, `.../invites/<inviteId>/resend`, `DELETE .../invites/<inviteId>`. */
export const teamInviteRoute = async (ctx: Ctx): Promise<Response | null> => {
  const method = ctx.request.method;
  const list = TEAM_INVITES_PATH.exec(ctx.url.pathname);
  if (list !== null) return method === "POST" ? createInvite(ctx, list[1]!) : null;
  const one = TEAM_INVITE_PATH.exec(ctx.url.pathname);
  if (one === null) return null;
  const resend = one[3] === "/resend";
  if (resend ? method !== "POST" : method !== "DELETE") return null;
  return inviteAction(ctx, one[1]!, one[2]!, resend);
};

/**
 * `PUT /cloud/teams/<id>/members/<accountId>` `{ role | permissions, projects? }` and `DELETE`
 * the same path. A member's permissions and projects change; an account that is not a member is
 * invited by id (it accepts itself). DELETE removes a member (and their project grants) or
 * withdraws the account's pending invite. Anyone may DELETE themselves: that is leaving the team.
 */
export const memberRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = MEMBER_PATH.exec(ctx.url.pathname);
  const method = ctx.request.method;
  if (match === null || (method !== "PUT" && method !== "DELETE")) return null;
  const [, teamId, accountId] = match as unknown as [string, string, string];
  const db = ctx.env.DB;
  const owner = { kind: "team" as const, id: teamId };
  const auth = method === "DELETE" ? ((await leaver(ctx, teamId, accountId)) ?? (await manager(ctx, teamId))) : await manager(ctx, teamId);
  if (auth instanceof Response) return auth;
  const theirs = await permissionsIn(db, accountId, owner);
  // A manager changes only members who hold no more than they do (only an owner changes an owner).
  if (theirs !== null && !within(theirs, auth.mine)) return forbidden("you can only change members who hold no more permissions than you");

  if (method === "DELETE") {
    if (theirs === null) {
      const withdrawn = await db
        .prepare("UPDATE team_invites SET status = 'withdrawn', decided_at = ? WHERE team_id = ? AND account_id = ? AND by_email = 0 AND status = 'pending'")
        .bind(ctx.nowS, teamId, accountId)
        .run();
      return withdrawn.meta.changes >= 1 ? noContent() : notFound();
    }
    if (isFullOwner(theirs) && (await fullOwners(db, teamId)) <= 1) return lastOwner();
    await db.batch([
      db.prepare("DELETE FROM team_members WHERE team_id = ? AND account_id = ?").bind(teamId, accountId),
      db.prepare("DELETE FROM team_grants WHERE team_id = ? AND account_id = ?").bind(teamId, accountId),
    ]);
    return noContent();
  }

  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const permissions = requestedPermissions(body, theirs ?? undefined);
  if (typeof permissions === "string") return badRequest(permissions);
  // No permission at all is no membership: remove the member (DELETE) instead.
  if (permissions.length === 0) return badRequest("a member holds at least one permission (remove them instead)");
  if (!within(permissions, auth.mine)) return forbidden("you can only give permissions you hold");
  const projects = body.projects === undefined ? undefined : await requestedProjects(db, teamId, body.projects, auth);
  if (projects instanceof Response) return projects;
  if (typeof projects === "string") return badRequest(projects);

  if (theirs === null) {
    // Not a member: an invite by account id, which the account accepts itself (`/join` or
    // `/cloud/invites/<id>/accept`). Until then it is not admitted by the team's hosts and its email
    // is not shown to the team.
    const account = await db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId).first<{ email: string | null }>();
    if (account === null) return json(404, { error: "no_such_account" });
    const pending = await db.prepare("SELECT id FROM team_invites WHERE team_id = ? AND account_id = ? AND by_email = 0 AND status = 'pending'").bind(teamId, accountId).first<{ id: string }>();
    if (pending === null && (await memberCount(db, teamId)) >= MEMBERS_PER_TEAM) return json(409, { error: "too_many_members" });
    if (pending === null) {
      await db
        .prepare(
          `INSERT INTO team_invites (id, team_id, email, account_id, permissions, projects_json, status, invited_by, created_at, by_email)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0)`,
        )
        .bind(`i-${randomToken(12)}`, teamId, normalizeEmail(account.email ?? ""), accountId, encodePermissions(permissions), JSON.stringify(projects ?? []), auth.sub, ctx.nowS)
        .run();
    } else {
      // The invite is now this manager's (accepting checks it against what they hold).
      await db
        .prepare("UPDATE team_invites SET permissions = ?, projects_json = COALESCE(?, projects_json), invited_by = ? WHERE id = ?")
        .bind(encodePermissions(permissions), projects === undefined ? null : JSON.stringify(projects), auth.sub, pending.id)
        .run();
    }
    return json(202, { invited: { accountId, role: roleOf(permissions), permissions } });
  }

  if (isFullOwner(theirs) && !isFullOwner(permissions) && (await fullOwners(db, teamId)) <= 1) return lastOwner();
  await db.batch([
    db.prepare("UPDATE team_members SET permissions = ? WHERE team_id = ? AND account_id = ?").bind(encodePermissions(permissions), teamId, accountId),
    ...(projects === undefined ? [] : grantStatements(db, teamId, accountId, projects, ctx.nowS, await ownProjects(db, teamId, auth))),
  ]);
  return json(200, { member: { accountId, role: roleOf(permissions), permissions } });
};
