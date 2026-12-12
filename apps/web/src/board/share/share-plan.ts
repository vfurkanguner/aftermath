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

export const AGENT_PICKUP = ["any", "own", "none"] as const;
export type AgentPickup = (typeof AGENT_PICKUP)[number];

export const AGENT_PICKUP_COPY: Readonly<Record<AgentPickup, { readonly label: string; readonly meaning: string }>> = {
  any: { label: "Any card in To do", meaning: "Each person's agents pull the next free card" },
  own: { label: "Only their owner's cards", meaning: "An agent starts cards assigned to the person it works for" },
  none: { label: "Nothing on their own", meaning: "Every card is started by hand" },
};

export const MERGE_APPROVERS = ["admins", "owner", "anyone"] as const;
export type MergeApprovers = (typeof MERGE_APPROVERS)[number];

export const MERGE_APPROVERS_COPY: Readonly<Record<MergeApprovers, { readonly label: string; readonly meaning: string }>> = {
  admins: { label: "Owners and admins", meaning: "A card waits in Merge until an owner or admin approves it" },
  owner: { label: "The card's owner", meaning: "Whoever owns the card approves its merge" },
  anyone: { label: "Any member", meaning: "Anyone who can start agents may approve" },
};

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
export const MOVES: readonly string[] = ["Cards, goals and their order", "Comments, reviews and test results", "The board's settings"];
export const STAYS: readonly string[] = ["Chats and their history", "Worktrees and code", "Agent accounts and keys"];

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

export const setInviteRole = (invites: readonly ShareInvite[], email: string, role: InviteRole): readonly ShareInvite[] =>
  invites.map((i) => (i.email === email ? { email, role } : i));

export const removeInvite = (invites: readonly ShareInvite[], email: string): readonly ShareInvite[] => invites.filter((i) => i.email !== email);

/** Why step 1 cannot go on yet, or null. */
export const whereProblem = (where: ShareWhere | null, workspaces: readonly Workspace[]): string | null => {
  if (where === null) return "Pick where the board lives.";
  if (where.kind === "new") {
    const name = where.name.trim();
    if (name === "") return "Name the organization.";
    if (name.length > ORG_NAME_MAX) return `Up to ${ORG_NAME_MAX} characters.`;
    return null;
  }
  if (where.kind === "org" && !workspaces.some((w) => w.kind === "org" && w.id === where.id)) return "Pick where the board lives.";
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

/** The default choice: the first organization when there is one, else Personal. */
export const defaultWhere = (workspaces: readonly Workspace[]): ShareWhere => {
  const org = workspaces.find((w) => w.kind === "org");
  return org?.kind === "org" ? { kind: "org", id: org.id } : { kind: "personal" };
};

/** The plan as handed on: a new organization's name trimmed, "open to the org" off for Personal. */
export const finishPlan = (plan: SharePlan): SharePlan => ({
  ...plan,
  where: plan.where.kind === "new" ? { kind: "new", name: plan.where.name.trim() } : plan.where,
  openToOrg: isOrg(plan.where) && plan.openToOrg,
});
