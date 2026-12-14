import { type Permission, type ProjectPermission, projectPart } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { RemoteAccessRegistryShape } from "../remote/registry.js";

/*
 * Cloud 4 (teams): a team's cloud host admits the team's members (their own account tokens, never a
 * shared secret) to the projects each was given, with what they may do there. The control plane's
 * heartbeat answer carries the roster: each member's permissions and its projects on this host
 * (`null`: an owner, every project). The host keeps no copy of its own but its existing access table
 * (remote-access spec): `remote_accounts` (a member is an account whose `google_sub` is its Aftermath
 * account id) and `remote_grants` (one row per project given, with its permissions). This module:
 *
 * - `TeamRoster`: the last roster the control plane sent (undefined before the first answer and on a
 *   host that is not a team's);
 * - `syncRoster`: brings the access table in line with a roster after each answer (accounts admitted
 *   as team members, and owner accounts admitted by their Aftermath account, the host's claimant
 *   included; devices paired without an account are never touched): a member's grants
 *   follow its projects and permissions; an account whose member left the team is revoked (its
 *   devices and streams end); a member who became or stopped being an owner changes kind (its
 *   streams end, so its apps reconnect and read their new access).
 */

export interface TeamMember {
  readonly accountId: string;
  readonly permissions: readonly Permission[];
  /** The projects of this host it was given; null: every project (an owner). */
  readonly projects: readonly string[] | null;
}

export interface TeamRoster {
  readonly current: () => readonly TeamMember[] | undefined;
  readonly member: (accountId: string) => TeamMember | undefined;
  readonly set: (members: readonly TeamMember[]) => void;
}

export const makeTeamRoster = (): TeamRoster => {
  let members: readonly TeamMember[] | undefined;
  return {
    current: () => members,
    member: (accountId) => members?.find((m) => m.accountId === accountId),
    set: (next) => {
      members = next;
    },
  };
};

/**
 * The roster an answer carries, or undefined when it carries none (an older control plane: the
 * access table is left alone). A member holding no permission at all is left out, so it is
 * treated as one who left (revoked), never as a reason to stop enforcing the roster.
 */
export const rosterOf = (answer: {
  readonly hasRoster: boolean;
  readonly members: readonly TeamMember[];
}): readonly TeamMember[] | undefined => (answer.hasRoster ? answer.members.filter((m) => m.permissions.length > 0) : undefined);

/** What a member's grants allow here: the project part of its permissions. */
export const grantOf = (member: TeamMember): readonly ProjectPermission[] => projectPart(member.permissions);

export interface SyncDeps {
  readonly registry: Pick<RemoteAccessRegistryShape, "setGrants">;
  /** Ends the account's live sessions (streams and sockets) without revoking it: its kind changed. */
  readonly endSessions: (accountId: string) => Effect.Effect<void>;
  /** Revokes an account for good (its row, its devices, their sockets): the remote service's. */
  readonly revoke: (accountId: string) => Effect.Effect<void, unknown>;
}

export interface SyncResult {
  readonly revoked: readonly string[];
  readonly regranted: readonly string[];
  readonly rekinded: readonly string[];
  /** Accounts whose kept grants now allow something else: their sessions were ended too. */
  readonly repermitted: readonly string[];
}

/** Brings the access table in line with `members` (see the module comment). Never fails. */
export const syncRoster = (members: readonly TeamMember[], deps: SyncDeps) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const accounts = yield* sql<{ id: string; kind: "owner" | "person"; sub: string | null }>`
      SELECT id, kind, google_sub AS sub FROM remote_accounts
      WHERE revoked_at IS NULL AND (team_member = 1 OR (kind = 'owner' AND google_sub IS NOT NULL))`;
    // Owner accounts admitted by their Aftermath account (the one that claimed or signed in to this
    // managed host) are the roster's to decide too: a team can demote or remove its host's creator.
    // On a managed host every owner account with a sub was admitted that way (it has no LAN pairing).
    const revoked: string[] = [];
    const regranted: string[] = [];
    const rekinded: string[] = [];
    const repermitted: string[] = [];
    // An empty roster is no answer to act on (a team keeps an owner): never revoke everyone on it.
    if (members.length === 0) return { revoked, regranted, rekinded, repermitted } satisfies SyncResult;
    for (const account of accounts) {
      // A team account without its member's id (never made so; defensively) cannot be matched: revoked.
      const member = account.sub === null ? undefined : members.find((m) => m.accountId === account.sub);
      if (member === undefined) {
        yield* deps.revoke(account.id).pipe(Effect.ignore);
        revoked.push(account.id);
        continue;
      }
      const kind = member.projects === null ? "owner" : "person";
      yield* sql`UPDATE remote_accounts SET team_member = 1 WHERE id = ${account.id} AND team_member = 0`;
      if (kind !== account.kind) {
        yield* sql`UPDATE remote_accounts SET kind = ${kind} WHERE id = ${account.id}`;
        if (kind === "owner") yield* sql`DELETE FROM remote_grants WHERE account_id = ${account.id}`;
        yield* deps.endSessions(account.id);
        rekinded.push(account.id);
      }
      if (kind === "person") {
        const change = yield* deps.registry.setGrants(account.id, member.projects ?? [], grantOf(member)).pipe(Effect.option);
        if (change._tag === "Some") {
          regranted.push(account.id);
          // Same projects, other permissions (Member to Viewer, say): its apps would keep offering
          // what it may no longer do. Its sessions end, so they reconnect and read their new access.
          if ((change.value.changed?.length ?? 0) > 0 && kind === account.kind) {
            yield* deps.endSessions(account.id);
            repermitted.push(account.id);
          }
        }
      }
    }
    return { revoked, regranted, rekinded, repermitted } satisfies SyncResult;
  }).pipe(Effect.orDie);
