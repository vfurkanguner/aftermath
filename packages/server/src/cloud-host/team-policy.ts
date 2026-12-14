import { policyOfPayload, TEAM_POLICY_AUDIENCE, TEAM_POLICY_TYP, type TeamPolicy } from "@aftermath/contracts";
import { type JWTVerifyGetKey, jwtVerify } from "jose";
import { discover } from "../remote/account-verify.js";

/*
 * Cloud 4d: a team's host checks the team policy the control plane sends in its heartbeat answer
 * (`packages/contracts/src/team-policy.ts`) before acting on it: an ES256 JWT, `typ`
 * `team-policy+jwt`, signed by one of the auth Worker's keys (its JWKS), `iss` the Worker's issuer,
 * `aud` `aftermath-team-policy`, `sub` this host's team, within `exp`. Any failure refuses the
 * policy whole (the host keeps the last one it checked); the token is never logged.
 */

const CLOCK_TOLERANCE_S = 30;

export interface PolicyCheck {
  /** The Worker's keys (its JWKS). */
  readonly keys: JWTVerifyGetKey;
  /** The Worker's issuer. */
  readonly issuer: string;
  /** The team this host belongs to: a policy for another team is refused. */
  readonly teamId: string;
}

/** The policy `token` carries when its signature and claims check out; null otherwise. */
export const verifyTeamPolicy = async (token: string, check: PolicyCheck): Promise<TeamPolicy | null> => {
  try {
    const { payload } = await jwtVerify(token, check.keys, {
      issuer: check.issuer,
      audience: TEAM_POLICY_AUDIENCE,
      typ: TEAM_POLICY_TYP,
      algorithms: ["ES256"],
      requiredClaims: ["exp", "iat", "sub"],
      clockTolerance: CLOCK_TOLERANCE_S,
    });
    const policy = policyOfPayload(payload as Record<string, unknown>);
    return policy !== null && policy.teamId === check.teamId ? policy : null;
  } catch {
    return null;
  }
};

/** The check against the auth Worker at `authUrl` (its discovery document names the issuer and JWKS). */
export const workerPolicyCheck = async (authUrl: string, teamId: string): Promise<PolicyCheck> => {
  const { issuer, jwks } = await discover(`${authUrl}/.well-known/openid-configuration`);
  return { keys: jwks, issuer, teamId };
};

/** The policy in force on this host: the newest checked one (a stale answer never rolls it back). */
export interface TeamPolicyStore {
  readonly current: () => TeamPolicy | null;
  /** Takes `policy` unless an older version than the one held; true when it changed. `null`: the team has none. */
  readonly set: (policy: TeamPolicy | null) => boolean;
}

export const makeTeamPolicyStore = (): TeamPolicyStore => {
  let held: TeamPolicy | null = null;
  return {
    current: () => held,
    set: (policy) => {
      if (policy !== null && held !== null && policy.teamId === held.teamId && policy.version < held.version) return false;
      if (JSON.stringify(policy) === JSON.stringify(held)) return false;
      held = policy;
      return true;
    },
  };
};
