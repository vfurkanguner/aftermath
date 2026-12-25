/*
 * Goal 5 "Sharing and organizations", card 1: what the Share board dialog decides, as plain data.
 *
 * A board starts local and moves to the cloud when it is shared. Step 1 ("Where it lives") picks
 * the workspace it moves to: an organization the person belongs to, Personal, or a new
 * organization named here. Step 2 ("Who works on it") lists the people invited and their roles,
 * whether everyone in the organization can join, what agents may pick up on their own and who
 * approves merges. Chats, worktrees, code, accounts and keys never move: they stay on each machine.
 *
 * Roles are the team presets of the auth Worker (`infra/auth-worker/src/cloud/access.ts`); an
 * invite never makes an owner (only an owner makes one, later, in the organization's settings).
 */

/** A workspace the board can live in: Personal, or an organization the person belongs to. */
export type Workspace =
  | { readonly kind: "personal" }
  | { readonly kind: "org"; readonly id: string; readonly name: string; readonly members: number };

/** Step 1's choice. */
export type ShareWhere =
  | { readonly kind: "personal" }
  | { readonly kind: "org"; readonly id: string }
  | { readonly kind: "new"; readonly name: string };

export const INVITE_ROLES = ["admin", "member", "viewer"] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];

export const ROLE_COPY: Readonly<Record<InviteRole | "owner", { readonly label: string; readonly meaning: string }>> = {
  owner: { label: "Owner", meaning: "Everything, billing and members included" },
  admin: { label: "Admin", meaning: "Runs the board, its settings and its members" },
  member: { label: "Member", meaning: "Makes cards and starts agents on them" },
  viewer: { label: "Viewer", meaning: "Reads the board, its cards and their results" },
};

/** Which cards an agent may start on its own: those assigned to its owner, or any card in To do. */
export const AGENT_PICKUP = ["assigned", "any"] as const;
export type AgentPickup = (typeof AGENT_PICKUP)[number];
export const AGENT_PICKUP_LABEL: Readonly<Record<AgentPickup, string>> = { assigned: "Only assigned", any: "Any in To do" };

/** Who approves before a card is merged: the card's owner, or any member. */
export const MERGE_APPROVERS = ["owner", "anyone"] as const;
export type MergeApprovers = (typeof MERGE_APPROVERS)[number];
export const MERGE_APPROVERS_LABEL: Readonly<Record<MergeApprovers, string>> = { owner: "Card owner", anyone: "Any member" };

export interface ShareInvite {
  readonly email: string;
  readonly role: InviteRole;
}

/** Everything the dialog decided, handed to whoever shares the board. */
export interface SharePlan {
  readonly where: ShareWhere;
  readonly invites: readonly ShareInvite[];
  /** "Everyone in <org> can join": only for an organization (a new one included). */
  readonly openToOrg: boolean;
  readonly agentPickup: AgentPickup;
  readonly mergeApprovers: MergeApprovers;
}

/** What moves to the cloud with the board, and what stays on each machine. */
export const MOVES = [
  { icon: "board", text: "Board, cards and goals" },
  { icon: "accounts", text: "Who owns each card" },
  { icon: "external", text: "Jira and Linear links" },
  { icon: "history", text: "Card activity" },
] as const;
export const STAYS = [
  { icon: "chat", text: "Threads, until you share one" },
  { icon: "worktree", text: "Worktrees and code" },
  { icon: "key", text: "Your accounts and keys" },
  { icon: "terminal", text: "Terminal sessions" },
] as const;

/** Same limit as the auth Worker's `validName`. */
export const ORG_NAME_MAX = 100;
export const INVITES_MAX = 50;

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** Splits pasted text ("a@x.com, b@y.com; c@z.com") into addresses, lower-cased, and the rest. */
export const parseEmails = (text: string): { readonly emails: readonly string[]; readonly invalid: readonly string[] } => {
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const token = raw.trim().replace(/^<|>$/g, "");
    if (token === "") continue;
    if (EMAIL.test(token)) {
      const email = token.toLowerCase();
      if (!emails.includes(email)) emails.push(email);
    } else invalid.push(token);
  }
  return { emails, invalid };
};

/**
 * Adds the addresses in `text` with `role`. An address already invited keeps its place and takes
 * the new role; `self` (the person sharing) is never invited. The list stops at `INVITES_MAX`.
 */
export const addInvites = (
  invites: readonly ShareInvite[],
  text: string,
  role: InviteRole,
  self?: string,
): { readonly invites: readonly ShareInvite[]; readonly invalid: readonly string[]; readonly full: boolean } => {
  const { emails, invalid } = parseEmails(text);
  const me = self?.toLowerCase();
  const next = [...invites];
  let full = false;
  for (const email of emails) {
    if (email === me) continue;
    const at = next.findIndex((i) => i.email === email);
    if (at >= 0) next[at] = { email, role };
    else if (next.length >= INVITES_MAX) full = true;
    else next.push({ email, role });
  }
  return { invites: next, invalid, full };
};

/**
 * The invites to share with: the confirmed ones plus what is still pending (chips and typed text
 * never confirmed with Invite), at the pending role. `blocked` when some of it cannot go (not an
 * address, or past the limit): sharing waits rather than drop anyone.
 */
export const invitesToShare = (
  invites: readonly ShareInvite[],
  chips: readonly string[],
  draft: string,
  role: InviteRole,
  self?: string,
): { readonly invites: readonly ShareInvite[]; readonly invalid: readonly string[]; readonly full: boolean; readonly blocked: boolean } => {
  const pending = [...chips, draft].join(" ").trim();
  if (pending === "") return { invites, invalid: [], full: false, blocked: false };
  const r = addInvites(invites, pending, role, self);
  return { ...r, blocked: r.full || r.invalid.length > 0 };
};

export const setInviteRole = (invites: readonly ShareInvite[], email: string, role: InviteRole): readonly ShareInvite[] =>
  invites.map((i) => (i.email === email ? { email, role } : i));

export const removeInvite = (invites: readonly ShareInvite[], email: string): readonly ShareInvite[] => invites.filter((i) => i.email !== email);

/** Why step 1 cannot go on yet, or null. */
export const whereProblem = (where: ShareWhere | null, workspaces: readonly Workspace[]): string | null => {
  if (where === null) return "Pick where the project lives.";
  if (where.kind === "new") {
    const name = where.name.trim();
    if (name === "") return "Name the organization.";
    if (name.length > ORG_NAME_MAX) return `Up to ${ORG_NAME_MAX} characters.`;
    return null;
  }
  if (where.kind === "org" && !workspaces.some((w) => w.kind === "org" && w.id === where.id)) return "Pick where the project lives.";
  return null;
};

/** The workspace's name as the dialog says it ("Personal", "Acme", or the new name). */
export const whereName = (where: ShareWhere, workspaces: readonly Workspace[]): string => {
  if (where.kind === "personal") return "Personal";
  if (where.kind === "new") return where.name.trim();
  const org = workspaces.find((w): w is Extract<Workspace, { kind: "org" }> => w.kind === "org" && w.id === where.id);
  return org?.name ?? "";
};

/** Whether "Everyone in <org> can join" applies (Personal has no one else to let in). */
export const isOrg = (where: ShareWhere): boolean => where.kind !== "personal";

/** The default choice: the organization asked from, else the first one, else Personal. */
export const defaultWhere = (workspaces: readonly Workspace[], startOn?: string): ShareWhere => {
  const org = workspaces.find((w) => w.kind === "org" && w.id === startOn) ?? workspaces.find((w) => w.kind === "org");
  return org?.kind === "org" ? { kind: "org", id: org.id } : { kind: "personal" };
};

/** The plan as handed on: a new organization's name trimmed, "open to the org" off for Personal. */
export const finishPlan = (plan: SharePlan): SharePlan => ({
  ...plan,
  where: plan.where.kind === "new" ? { kind: "new", name: plan.where.name.trim() } : plan.where,
  openToOrg: isOrg(plan.where) && plan.openToOrg,
});

/** An organization as the auth Worker lists it (`GET /cloud/teams`): what the dialog needs of it. */
export interface TeamLike {
  readonly teamId: string;
  readonly name: string;
  readonly permissions: readonly string[];
  readonly members: readonly unknown[];
}

/**
 * "Where it lives": the account's organizations a board can be shared to (the Worker lets only
 * those whose role may manage boards, owners and admins, share one), then Personal.
 */
export const workspacesFromTeams = (teams: readonly TeamLike[]): readonly Workspace[] => [
  ...teams.filter((t) => t.permissions.includes("board.manage")).map((t): Workspace => ({ kind: "org", id: t.teamId, name: t.name, members: Math.max(1, t.members.length) })),
  { kind: "personal" },
];

/** A shared board as the dialog reopens it: its organization and the options saved (defaults when none). */
export const initialFromShared = (
  orgId: string,
  options: { readonly openToOrg: boolean; readonly agentPickup: AgentPickup; readonly mergeApprovers: MergeApprovers } | undefined,
): { readonly where: ShareWhere; readonly openToOrg: boolean; readonly agentPickup: AgentPickup; readonly mergeApprovers: MergeApprovers } => ({
  where: { kind: "org", id: orgId },
  openToOrg: options?.openToOrg ?? true,
  agentPickup: options?.agentPickup ?? "assigned",
  mergeApprovers: options?.mergeApprovers ?? "owner",
});
