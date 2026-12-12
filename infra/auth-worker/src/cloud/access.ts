import type { Ctx } from "../context.js";
import type { D1Database } from "../env.js";
import { json } from "../http.js";

/*
 * Who may do what with a cloud host, a team's usage or its limits. A personal host's account is its
 * owner. In a team, roles are presets: owner and admin manage (create, remove, update, snapshot,
 * limits, members), a member also opens (wakes) and puts to sleep, a viewer only sees.
 */

export type OwnerKind = "account" | "team";
export interface Owner {
  kind: OwnerKind;
  id: string;
}
export type Role = "owner" | "admin" | "member" | "viewer";
export const ROLES: readonly Role[] = ["owner", "admin", "member", "viewer"];
export type Action = "view" | "use" | "manage";

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
const NEEDS: Record<Action, number> = { view: 0, use: 1, manage: 2 };

export const roleIn = async (db: D1Database, accountId: string, owner: Owner): Promise<Role | null> => {
  if (owner.kind === "account") return owner.id === accountId ? "owner" : null;
  const row = await db.prepare("SELECT role FROM team_members WHERE team_id = ? AND account_id = ?").bind(owner.id, accountId).first<{ role: Role }>();
  return row?.role ?? null;
};

export const allows = (role: Role | null, action: Action): boolean => role !== null && RANK[role] >= NEEDS[action];

/** The owner a request names: `teamId` (a team the caller is in) or else the caller's own account. */
export const ownerFor = (accountId: string, teamId: unknown): Owner | null => {
  if (teamId === undefined || teamId === null || teamId === "") return { kind: "account", id: accountId };
  return typeof teamId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(teamId) ? { kind: "team", id: teamId } : null;
};

/** The accounts a host admits, with their roles: the account itself, or every member of the team. */
export const membersOf = async (db: D1Database, owner: Owner): Promise<{ accountId: string; role: Role }[]> => {
  if (owner.kind === "account") return [{ accountId: owner.id, role: "owner" }];
  const { results } = await db.prepare("SELECT account_id, role FROM team_members WHERE team_id = ? ORDER BY created_at, rowid").bind(owner.id).all<{ account_id: string; role: Role }>();
  return results.map((r) => ({ accountId: r.account_id, role: r.role }));
};

const BODY_MAX = 32_768;

/** A JSON object body, or a 400/413 response. */
export const readBody = async (ctx: Ctx): Promise<Record<string, unknown> | Response> => {
  const text = await ctx.request.text().catch(() => "");
  if (text.length > BODY_MAX) return json(413, { error: "invalid_request", error_description: "body too large" });
  if (text.trim() === "") return {};
  try {
    const body = JSON.parse(text) as unknown;
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // falls through
  }
  return json(400, { error: "invalid_request", error_description: "send a JSON object" });
};

export const badRequest = (message: string): Response => json(400, { error: "invalid_request", error_description: message });
export const forbidden = (message = "you cannot do that here"): Response => json(403, { error: "forbidden", error_description: message });

export const NAME_MAX = 100;
export const validName = (name: unknown): name is string =>
  typeof name === "string" && name.trim() !== "" && name.length <= NAME_MAX && !/[\u0000-\u001f\u007f]/.test(name);
