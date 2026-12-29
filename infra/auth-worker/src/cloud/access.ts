import type { Ctx } from "../context.js";
import type { D1Database } from "../env.js";
import { json } from "../http.js";
import { sha256b64url } from "../jose.js";

import {
  decodePermissions,
  expandRole,
  type Permission,
  presetOf,
  type RolePreset,
  ROLE_PRESETS,
} from "../../../../packages/contracts/src/team-permissions.js";

/*
 * Who may do what with a cloud host, a team's usage, its limits or its members (Cloud 4: permissions
 * with meanings, `team-permissions.ts`). A personal host's account holds every permission. In a team
 * each member holds the permissions stored for them; Owner, Admin, Member and Viewer are presets the
 * client expands, never stored. Seeing the team's hosts and usage needs only membership; opening
 * (waking) and putting a host to sleep needs `project.write`; creating, removing, updating and
 * snapshotting hosts `machines.manage`; members `members.manage`; spend limits `billing`.
 */

export type OwnerKind = "account" | "team";
export interface Owner {
  kind: OwnerKind;
  id: string;
}
/** A preset's name, or "custom": only ever derived from permissions, for display and old clients. */
export type Role = RolePreset | "custom";
export const ROLES: readonly RolePreset[] = ROLE_PRESETS;
export type Action = "view" | "use" | "manage" | "members" | "billing";

const NEEDS: Record<Action, Permission | null> = {
  view: null,
  use: "project.write",
  manage: "machines.manage",
  members: "members.manage",
  billing: "billing",
};

export const ALL_PERMISSIONS: readonly Permission[] = expandRole("owner");

/** The permissions `accountId` holds for `owner`, or null when it is not a member. */
export const permissionsIn = async (db: D1Database, accountId: string, owner: Owner): Promise<Permission[] | null> => {
  if (owner.kind === "account") return owner.id === accountId ? [...ALL_PERMISSIONS] : null;
  const row = await db
    .prepare("SELECT permissions FROM team_members WHERE team_id = ? AND account_id = ?")
    .bind(owner.id, accountId)
    .first<{ permissions: string }>();
  return row === null ? null : decodePermissions(row.permissions);
};

export const allows = (permissions: readonly Permission[] | null, action: Action): boolean => {
  if (permissions === null) return false;
  const need = NEEDS[action];
  return need === null || permissions.includes(need);
};

/** Holds every permission: an owner (a team keeps at least one). */
export const isFullOwner = (permissions: readonly Permission[] | null): boolean =>
  permissions !== null && ALL_PERMISSIONS.every((p) => permissions.includes(p));

export const roleOf = (permissions: readonly Permission[]): Role => presetOf(permissions);

/** The owner a request names: `teamId` (a team the caller is in) or else the caller's own account. */
export const ownerFor = (accountId: string, teamId: unknown): Owner | null => {
  if (teamId === undefined || teamId === null || teamId === "") return { kind: "account", id: accountId };
  return typeof teamId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(teamId) ? { kind: "team", id: teamId } : null;
};

export interface MemberGrant {
  accountId: string;
  /** Derived from `permissions` (old hosts read it). */
  role: Role;
  permissions: Permission[];
}

/** The accounts a host admits, with their permissions: the account itself, or every member of the team. */
export const membersOf = async (db: D1Database, owner: Owner): Promise<MemberGrant[]> => {
  if (owner.kind === "account") return [{ accountId: owner.id, role: "owner", permissions: [...ALL_PERMISSIONS] }];
  const { results } = await db
    .prepare("SELECT account_id, permissions FROM team_members WHERE team_id = ? ORDER BY created_at, rowid")
    .bind(owner.id)
    .all<{ account_id: string; permissions: string }>();
  return results.map((r) => {
    const permissions = decodePermissions(r.permissions);
    return { accountId: r.account_id, role: roleOf(permissions), permissions };
  });
};

const CONTROL_TOKEN = /^Bearer ([A-Za-z0-9_-]{20,100})$/;

/** The managed host whose control token the request carries; null: none, or one being removed. */
export const hostByToken = async (ctx: Ctx): Promise<{ id: string; owner_kind: "account" | "team"; owner_id: string } | null> => {
  const match = CONTROL_TOKEN.exec(ctx.request.headers.get("authorization") ?? "");
  if (match === null) return null;
  return ctx.env.DB.prepare("SELECT id, owner_kind, owner_id FROM cloud_hosts WHERE control_hash = ? AND state <> 'removing'")
    .bind(await sha256b64url(match[1]!))
    .first();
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
