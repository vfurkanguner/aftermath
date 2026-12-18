import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError } from "./errors.js";
import { ROLE_PRESETS } from "./team-permissions.js";

/*
 * Settings › Organization (UI v2): the teams this Mac's
 * Aftermath account belongs to, their members and invites, and the invites waiting for the account,
 * each with its consent screen. Every call goes to the auth Worker's teams routes
 * (`infra/auth-worker/src/cloud/teams.ts`) with the signed-in account's token; nothing is kept here.
 * Roles are only presets (`team-permissions.ts`): what is sent and stored is permissions.
 */

/** A project of one of the team's hosts, as a grant names it. */
export const TeamProject = Schema.Struct({ hostId: Schema.String, projectId: Schema.String, name: Schema.String });
export type TeamProject = typeof TeamProject.Type;

/** A role preset, or "custom" for a set that matches none. */
export const TeamRole = Schema.Literals([...ROLE_PRESETS, "custom"]);
export type TeamRole = typeof TeamRole.Type;

export const TeamMember = Schema.Struct({
  accountId: Schema.String,
  email: Schema.NullOr(Schema.String),
  role: TeamRole,
  permissions: Schema.Array(Schema.String),
  projects: Schema.Array(TeamProject),
});
export type TeamMember = typeof TeamMember.Type;

export const TEAM_INVITE_STATUSES = ["pending", "accepted", "declined", "withdrawn"] as const;

/** An invite the team sent (its member managers see these). */
export const SentTeamInvite = Schema.Struct({
  inviteId: Schema.String,
  email: Schema.NullOr(Schema.String),
  accountId: Schema.NullOr(Schema.String),
  role: TeamRole,
  permissions: Schema.Array(Schema.String),
  projects: Schema.Array(TeamProject),
  status: Schema.Literals(TEAM_INVITE_STATUSES),
  sentAt: Schema.NullOr(Schema.Number),
  sends: Schema.Number,
});
export type SentTeamInvite = typeof SentTeamInvite.Type;

/** UI v3 (P8c): the team's invite link, as its member managers see it. */
export const INVITE_LINK_ROLES = ["member", "viewer"] as const;
export const INVITE_LINK_DAYS = [1, 7, 30] as const;
export const TeamInviteLink = Schema.Struct({
  /** `https://<worker>/join/<token>`: whoever opens it while it lives can join. */
  url: Schema.String,
  role: TeamRole,
  createdAt: Schema.Number,
  /** Unix seconds. */
  expiresAt: Schema.Number,
  uses: Schema.Number,
});
export type TeamInviteLink = typeof TeamInviteLink.Type;

/** What joining with a link gives, shown before joining (`consent`, as an invite's). */
export const TeamInviteLinkPreview = Schema.Struct({
  teamId: Schema.String,
  name: Schema.String,
  logo: Schema.optionalKey(Schema.String),
  role: TeamRole,
  expiresAt: Schema.Number,
  /** Already a member: joining changes nothing. */
  member: Schema.Boolean,
  consent: Schema.Struct({ allows: Schema.Array(Schema.String), doesNotAllow: Schema.Array(Schema.String) }),
});
export type TeamInviteLinkPreview = typeof TeamInviteLinkPreview.Type;

/** An invite link's token: `l-<id>.<mac>`. */
export const INVITE_LINK_TOKEN_RE = /^l-[A-Za-z0-9_-]{8,64}\.[A-Za-z0-9_-]{16,64}$/;

/** The token in a pasted invite link (its URL, or the token alone), or null. */
export const inviteLinkToken = (text: string): string | null => {
  const t = text.trim();
  if (INVITE_LINK_TOKEN_RE.test(t)) return t;
  const m = /^https?:\/\/[^/\s]+\/join\/([^/?#\s]+)\/?(?:[?#].*)?$/.exec(t);
  return m !== null && INVITE_LINK_TOKEN_RE.test(m[1]!) ? m[1]! : null;
};

export const Team = Schema.Struct({
  teamId: Schema.String,
  name: Schema.String,
  /** UI v3 (P8c): the organization's logo, a PNG, JPEG or WebP data URL (`org-logo.ts`). */
  logo: Schema.optionalKey(Schema.String),
  /** UI v3 (P8c): its live invite link; member managers only. */
  inviteLink: Schema.optionalKey(TeamInviteLink),
  /** The caller's own role and permissions in it. */
  role: TeamRole,
  permissions: Schema.Array(Schema.String),
  members: Schema.Array(TeamMember),
  /** Empty unless the caller may manage members. */
  invites: Schema.Array(SentTeamInvite),
});
export type Team = typeof Team.Type;

/** An invite waiting for this account, with its consent screen's words (`consentLines`). */
export const ReceivedTeamInvite = Schema.Struct({
  inviteId: Schema.String,
  teamId: Schema.String,
  name: Schema.String,
  role: TeamRole,
  permissions: Schema.Array(Schema.String),
  projects: Schema.Array(TeamProject),
  invitedBy: Schema.NullOr(Schema.String),
  consent: Schema.Struct({ allows: Schema.Array(Schema.String), doesNotAllow: Schema.Array(Schema.String) }),
});
export type ReceivedTeamInvite = typeof ReceivedTeamInvite.Type;

export const TeamsView = Schema.Struct({
  /** The signed-in account's email (to mark "you" in the members list). */
  email: Schema.NullOr(Schema.String),
  teams: Schema.Array(Team),
  invites: Schema.Array(ReceivedTeamInvite),
});
export type TeamsView = typeof TeamsView.Type;

/**
 * Why a team request failed: `not-signed-in` (no Aftermath account on this Mac), `refused` (the
 * Worker said no: `message` says why, in its words), `unavailable` (the Worker could not be reached).
 */
export const TEAM_REQUEST_FAILURES = ["not-signed-in", "refused", "unavailable"] as const;
export class TeamRequestFailed extends Schema.TaggedError<TeamRequestFailed>()("TeamRequestFailed", {
  reason: Schema.Literals(TEAM_REQUEST_FAILURES),
  status: Schema.Number,
  message: Schema.String,
}) {}

/** The Worker's error codes, in the words Settings shows. */
export const TEAM_ERROR_WORDS: Readonly<Record<string, string>> = {
  already_member: "They are already a member.",
  too_many_members: "The organization has as many members as it can hold.",
  too_many_invite_emails: "Too many invite emails were sent today. Try again tomorrow.",
  too_many_sends: "This invite was sent too often or too recently. Wait a minute.",
  email_not_set_up: "Invite emails are not set up for this organization.",
  email_not_sent: "The invite email could not be sent.",
  last_owner: "An organization keeps at least one owner.",
  not_pending: "That invite was already answered or withdrawn.",
  forbidden: "You can't do that in this organization.",
  not_found: "It no longer exists.",
  logo_invalid: "That image can't be the logo. Use a PNG, JPEG or WebP.",
  logo_too_large: "A logo is at most 64 KB.",
  link_expired: "This invite link expired or was turned off. Ask the organization for a new one.",
  invite_links_not_set_up: "Invite links are not set up on this server.",
  too_many_teams: "You own as many organizations as one account can. Leave or hand over one first.",
};

/**
 * What an invite can give: the projects of the team's hosts this Mac can reach (its paired links),
 * read from each host; `unreachable` names the team's hosts it could not read (not paired from this
 * Mac, asleep, or offline).
 */
export const TeamProjects = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ hostId: Schema.String, hostName: Schema.String, projectId: Schema.String, name: Schema.String })),
  unreachable: Schema.Array(Schema.String),
});
export type TeamProjects = typeof TeamProjects.Type;

/** UI v3 (P8e): an organization made in the cloud (Create an organization, Move to the cloud). */
export const CreatedTeam = Schema.Struct({ teamId: Schema.String, name: Schema.String });
export type CreatedTeam = typeof CreatedTeam.Type;

export const TeamRpcs = RpcGroup.make(
  /** UI v3 (P8e): makes an organization in the cloud; the signed-in account is its owner. */
  Rpc.make("CreateTeam", { payload: { name: Schema.String }, success: CreatedTeam, error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** The account's teams and the invites waiting for it; null when this Mac is not signed in. */
  Rpc.make("GetTeams", { payload: {}, success: Schema.NullOr(TeamsView), error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** The projects an invite to the team can give (its hosts' projects, read over this Mac's links). */
  Rpc.make("ListTeamProjects", { payload: { teamId: Schema.String }, success: TeamProjects, error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** Invites a person by email with a role preset and the projects chosen. */
  Rpc.make("InviteToTeam", {
    payload: { teamId: Schema.String, email: Schema.String, role: Schema.Literals(ROLE_PRESETS), projects: Schema.Array(TeamProject) },
    success: Schema.Struct({ sent: Schema.Boolean }),
    error: Schema.Union([TeamRequestFailed, DbError]),
  }),
  Rpc.make("ResendTeamInvite", { payload: { teamId: Schema.String, inviteId: Schema.String }, error: Schema.Union([TeamRequestFailed, DbError]) }),
  Rpc.make("WithdrawTeamInvite", { payload: { teamId: Schema.String, inviteId: Schema.String }, error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** The invitee's consent screen: accept or decline an invite waiting for this account. */
  Rpc.make("AnswerTeamInvite", { payload: { inviteId: Schema.String, accept: Schema.Boolean }, error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** Changes a member's role (a preset; their projects stay). */
  Rpc.make("SetTeamMemberRole", {
    payload: { teamId: Schema.String, accountId: Schema.String, role: Schema.Literals(ROLE_PRESETS) },
    error: Schema.Union([TeamRequestFailed, DbError]),
  }),
  Rpc.make("RemoveTeamMember", { payload: { teamId: Schema.String, accountId: Schema.String }, error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** UI v3 (P8c): sets the logo (a data URL `org-logo.ts` accepts) or clears it (null). */
  Rpc.make("SetTeamLogo", {
    payload: { teamId: Schema.String, logo: Schema.NullOr(Schema.String) },
    success: Schema.Struct({ logo: Schema.NullOr(Schema.String) }),
    error: Schema.Union([TeamRequestFailed, DbError]),
  }),
  /** Makes the team's invite link (the last one stops working). */
  Rpc.make("CreateTeamInviteLink", {
    payload: { teamId: Schema.String, role: Schema.Literals(INVITE_LINK_ROLES), days: Schema.Literals(INVITE_LINK_DAYS) },
    success: TeamInviteLink,
    error: Schema.Union([TeamRequestFailed, DbError]),
  }),
  Rpc.make("RevokeTeamInviteLink", { payload: { teamId: Schema.String }, error: Schema.Union([TeamRequestFailed, DbError]) }),
  /** What joining with a pasted link gives (`link`: its URL or token). */
  Rpc.make("PreviewTeamInviteLink", { payload: { link: Schema.String }, success: TeamInviteLinkPreview, error: Schema.Union([TeamRequestFailed, DbError]) }),
  Rpc.make("JoinTeamByLink", { payload: { link: Schema.String }, success: Schema.Struct({ teamId: Schema.String }), error: Schema.Union([TeamRequestFailed, DbError]) }),
);
