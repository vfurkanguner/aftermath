import type { Ctx } from "../context.js";
import { json } from "../http.js";
import { randomToken } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, readBody, roleIn, ROLES, validName, type Role } from "./access.js";

/*
 * Teams, the minimum cloud hosts and spend limits need: create one (its creator is the owner), list
 * yours, and set or remove a member's role by account id. Nobody joins without consent: adding an
 * account only invites it; it becomes a member (admitted by the team's hosts, its email shown to the
 * team) when it accepts with `POST /cloud/teams/<id>/join`. Invites by email with a consent screen
 * that spells out what access means are phase 4 ("Team features").
 */

const MEMBER_PATH = /^\/cloud\/teams\/([A-Za-z0-9_-]{8,64})\/members\/([A-Za-z0-9_-]{1,128})$/;
const JOIN_PATH = /^\/cloud\/teams\/([A-Za-z0-9_-]{8,64})\/join$/;
export const TEAMS_PER_ACCOUNT = 10;
export const MEMBERS_PER_TEAM = 100;

export const listTeams = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const db = ctx.env.DB;
  const { results } = await db
    .prepare("SELECT t.id, t.name, m.role FROM teams t JOIN team_members m ON m.team_id = t.id WHERE m.account_id = ? ORDER BY t.created_at")
    .bind(who.sub)
    .all<{ id: string; name: string; role: Role }>();
  const teams = await Promise.all(
    results.map(async (t) => {
      const members = await db
        .prepare("SELECT m.account_id, m.role, a.email FROM team_members m JOIN accounts a ON a.id = m.account_id WHERE m.team_id = ? ORDER BY m.created_at, m.rowid")
        .bind(t.id)
        .all<{ account_id: string; role: Role; email: string | null }>();
      const invited = allows(t.role, "manage")
        ? (await db.prepare("SELECT account_id, role FROM team_invites WHERE team_id = ? ORDER BY created_at").bind(t.id).all<{ account_id: string; role: Role }>()).results
        : [];
      return {
        teamId: t.id,
        name: t.name,
        role: t.role,
        members: members.results.map((m) => ({ accountId: m.account_id, role: m.role, email: m.email })),
        // Pending invites, without emails: the account has not agreed to share it with the team.
        invited: invited.map((i) => ({ accountId: i.account_id, role: i.role })),
      };
    }),
  );
  const { results: invites } = await db
    .prepare("SELECT t.id, t.name, i.role FROM team_invites i JOIN teams t ON t.id = i.team_id WHERE i.account_id = ? ORDER BY i.created_at")
    .bind(who.sub)
    .all<{ id: string; name: string; role: Role }>();
  return json(200, { teams, invites: invites.map((i) => ({ teamId: i.id, name: i.name, role: i.role })) });
};

/** `POST /cloud/teams/<id>/join`: the caller accepts their invite and becomes a member. */
export const joinRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = JOIN_PATH.exec(ctx.url.pathname);
  if (match === null || ctx.request.method !== "POST") return null;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const teamId = match[1]!;
  const db = ctx.env.DB;
  const invite = await db.prepare("SELECT role FROM team_invites WHERE team_id = ? AND account_id = ?").bind(teamId, who.sub).first<{ role: Role }>();
  if (invite === null) return json(404, { error: "not_found" });
  await db.batch([
    db
      .prepare(
        `INSERT INTO team_members (team_id, account_id, role, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (team_id, account_id) DO UPDATE SET role = excluded.role`,
      )
      .bind(teamId, who.sub, invite.role, ctx.nowS),
    db.prepare("DELETE FROM team_invites WHERE team_id = ? AND account_id = ?").bind(teamId, who.sub),
  ]);
  return json(200, { member: { accountId: who.sub, role: invite.role } });
};

export const createTeam = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (!validName(body.name)) return badRequest("name is required (up to 100 characters)");
  const db = ctx.env.DB;
  const owned = await db.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ? AND role = 'owner'").bind(who.sub).first<{ n: number }>();
  if ((owned?.n ?? 0) >= TEAMS_PER_ACCOUNT) return json(409, { error: "too_many_teams" });
  const id = `t-${randomToken(12)}`;
  await db.batch([
    db.prepare("INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)").bind(id, (body.name as string).trim(), ctx.nowS),
    db.prepare("INSERT INTO team_members (team_id, account_id, role, created_at) VALUES (?, ?, 'owner', ?)").bind(id, who.sub, ctx.nowS),
  ]);
  return json(201, { team: { teamId: id, name: (body.name as string).trim(), role: "owner" } });
};

/** `PUT /cloud/teams/<id>/members/<accountId>` `{ role }` and `DELETE` the same path. */
export const memberRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = MEMBER_PATH.exec(ctx.url.pathname);
  const method = ctx.request.method;
  if (match === null || (method !== "PUT" && method !== "DELETE")) return null;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const [, teamId, accountId] = match as unknown as [string, string, string];
  const db = ctx.env.DB;
  const owner = { kind: "team" as const, id: teamId };
  const mine = await roleIn(db, who.sub, owner);
  if (mine === null) return json(404, { error: "not_found" });
  if (!allows(mine, "manage")) return forbidden("only the team's owners and admins change its members");
  const theirs = await roleIn(db, accountId, owner);
  // Only an owner changes or removes an owner, or makes one.
  if (theirs === "owner" && mine !== "owner") return forbidden("only an owner can change an owner");

  if (method === "DELETE") {
    if (theirs === null) {
      const withdrawn = await db.prepare("DELETE FROM team_invites WHERE team_id = ? AND account_id = ?").bind(teamId, accountId).run();
      return withdrawn.meta.changes === 1 ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : json(404, { error: "not_found" });
    }
    if (theirs === "owner") {
      const owners = await db.prepare("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND role = 'owner'").bind(teamId).first<{ n: number }>();
      if ((owners?.n ?? 0) <= 1) return json(409, { error: "last_owner", error_description: "A team keeps at least one owner." });
    }
    await db.prepare("DELETE FROM team_members WHERE team_id = ? AND account_id = ?").bind(teamId, accountId).run();
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }

  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const role = body.role as Role;
  if (!ROLES.includes(role)) return badRequest(`role is one of: ${ROLES.join(", ")}`);
  if (role === "owner" && mine !== "owner") return forbidden("only an owner can make an owner");
  if (theirs === "owner" && role !== "owner") {
    const owners = await db.prepare("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND role = 'owner'").bind(teamId).first<{ n: number }>();
    if ((owners?.n ?? 0) <= 1) return json(409, { error: "last_owner", error_description: "A team keeps at least one owner." });
  }
  if (theirs === null) {
    // Not a member: an invite, which the account accepts itself (`/join`). Until then it is not
    // admitted by the team's hosts and its email is not shown to the team.
    const exists = await db.prepare("SELECT id FROM accounts WHERE id = ?").bind(accountId).first();
    if (exists === null) return json(404, { error: "no_such_account" });
    const count = await db
      .prepare("SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = ?) + (SELECT COUNT(*) FROM team_invites WHERE team_id = ?) AS n")
      .bind(teamId, teamId)
      .first<{ n: number }>();
    if ((count?.n ?? 0) >= MEMBERS_PER_TEAM) return json(409, { error: "too_many_members" });
    await db
      .prepare(
        `INSERT INTO team_invites (team_id, account_id, role, invited_by, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (team_id, account_id) DO UPDATE SET role = excluded.role`,
      )
      .bind(teamId, accountId, role, who.sub, ctx.nowS)
      .run();
    return json(202, { invited: { accountId, role } });
  }
  await db
    .prepare(
      `INSERT INTO team_members (team_id, account_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (team_id, account_id) DO UPDATE SET role = excluded.role`,
    )
    .bind(teamId, accountId, role, ctx.nowS)
    .run();
  return json(200, { member: { accountId, role } });
};
