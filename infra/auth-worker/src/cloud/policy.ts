import type { Ctx } from "../context.js";
import type { D1Database } from "../env.js";
import { json } from "../http.js";
import { signJwt, type SigningKeys } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import {
  parsePolicyFields,
  TEAM_POLICY_AUDIENCE,
  TEAM_POLICY_TTL_S,
  TEAM_POLICY_TYP,
  type TeamPolicy,
} from "../../../../packages/contracts/src/team-policy.js";
import { allows, badRequest, forbidden, permissionsIn, readBody } from "./access.js";

/*
 * Cloud 4d: a team's policy (`packages/contracts/src/team-policy.ts`): locked settings, allowed
 * models, minimum app version. Every member reads it (`GET /cloud/teams/<id>/policy`); member
 * managers (`members.manage`) replace it (`PUT`, the Settings › Organization screen). It is served
 * signed with the Worker's signing key, as a `team-policy+jwt` (`iss` this Worker, `aud`
 * `aftermath-team-policy`, `sub` the team), here and in every heartbeat answer of the team's
 * hosts; apps and hosts check the signature against `/jwks` before acting on it.
 */

const POLICY_PATH = /^\/cloud\/teams\/([A-Za-z0-9_-]{8,64})\/policy$/;

interface PolicyRow {
  team_id: string;
  locked_json: string;
  allowed_models_json: string | null;
  min_app_version: string | null;
  version: number;
}

/** The team's stored policy, or null when it never set one (nothing locked, any model, any version). */
export const policyOf = async (db: D1Database, teamId: string): Promise<TeamPolicy | null> => {
  const row = await db.prepare("SELECT * FROM team_policies WHERE team_id = ?").bind(teamId).first<PolicyRow>();
  if (row === null) return null;
  const parse = (text: string | null): unknown => {
    if (text === null) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  };
  const fields = parsePolicyFields({ locked: parse(row.locked_json), allowedModels: parse(row.allowed_models_json), minAppVersion: row.min_app_version });
  // A stored policy is one this Worker validated; one it cannot read is served as nothing locked.
  if (typeof fields === "string") return { teamId, version: row.version, locked: {}, allowedModels: null, minAppVersion: null };
  return { teamId, version: row.version, ...fields };
};

/** The policy as a signed token (ES256, `typ` `team-policy+jwt`), good for `TEAM_POLICY_TTL_S`. */
export const signPolicy = (keys: SigningKeys, issuer: string, policy: TeamPolicy, nowS: number): Promise<string> =>
  signJwt(keys, TEAM_POLICY_TYP, {
    iss: issuer,
    aud: TEAM_POLICY_AUDIENCE,
    sub: policy.teamId,
    iat: nowS,
    exp: nowS + TEAM_POLICY_TTL_S,
    ver: policy.version,
    locked: policy.locked,
    allowedModels: policy.allowedModels,
    minAppVersion: policy.minAppVersion,
  });

/** The signed policy of a team, or null when it has none. */
export const signedPolicyOf = async (ctx: Ctx, teamId: string): Promise<string | null> => {
  const policy = await policyOf(ctx.env.DB, teamId);
  return policy === null ? null : signPolicy(ctx.keys, ctx.issuer, policy, ctx.nowS);
};

const answer = async (ctx: Ctx, policy: TeamPolicy | null, status = 200): Promise<Response> =>
  json(status, { policy, token: policy === null ? null : await signPolicy(ctx.keys, ctx.issuer, policy, ctx.nowS) });

/** `GET /cloud/teams/<id>/policy` (members) and `PUT` the same path (member managers). */
export const policyRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = POLICY_PATH.exec(ctx.url.pathname);
  const method = ctx.request.method;
  if (match === null || (method !== "GET" && method !== "PUT")) return null;
  const teamId = match[1]!;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const db = ctx.env.DB;
  const mine = await permissionsIn(db, who.sub, { kind: "team", id: teamId });
  if (mine === null) return json(404, { error: "not_found" });
  if (method === "GET") return answer(ctx, await policyOf(db, teamId));

  if (!allows(mine, "members")) return forbidden("changing the team's policy needs the members permission");
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const fields = parsePolicyFields(body);
  if (typeof fields === "string") return badRequest(fields);
  await db
    .prepare(
      `INSERT INTO team_policies (team_id, locked_json, allowed_models_json, min_app_version, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (team_id) DO UPDATE SET locked_json = excluded.locked_json, allowed_models_json = excluded.allowed_models_json,
         min_app_version = excluded.min_app_version, version = team_policies.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(teamId, JSON.stringify(fields.locked), fields.allowedModels === null ? null : JSON.stringify(fields.allowedModels), fields.minAppVersion, who.sub, ctx.nowS)
    .run();
  return answer(ctx, await policyOf(db, teamId));
};
