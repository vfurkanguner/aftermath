import {
  expandRole,
  LOCKABLE_SETTINGS,
  isLockableSetting,
  ROLE_LABELS,
  ROLE_PRESETS,
  type RolePreset,
  type Team,
  type TeamMember,
  type TeamPolicyView,
  type TeamProject,
} from "@aftermath/contracts";

/*
 * Settings › Organization: the words and choices of the section (pure, so they are tested apart).
 */

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Whether the caller may invite, change and remove people (`members.manage`). */
export const canManageMembers = (team: Team): boolean => team.permissions.includes("members.manage");

/** A full owner: every permission, so every project. */
export const isFullOwner = (permissions: readonly string[]): boolean => expandRole("owner").every((p) => permissions.includes(p));

/** The presets the caller may give: only those within their own permissions (the Worker refuses others). */
export const roleChoices = (team: Team): RolePreset[] => ROLE_PRESETS.filter((r) => expandRole(r).every((p) => team.permissions.includes(p)));

/** What each role may do, under its name in the role menu. */
export const ROLE_MEANING: Readonly<Record<RolePreset, string>> = {
  owner: "Everything, also billing and deletion",
  admin: "Invites people, manages projects",
  member: "Works on the projects they were given",
  viewer: "Reads the projects they were given",
};

/** What leaving asks for first: an organization keeps an owner, so its only one names the next. */
export type LeaveStep = { readonly kind: "ready" } | { readonly kind: "choose-owner"; readonly from: readonly TeamMember[] } | { readonly kind: "alone" };

export const leaveStep = (team: Team, me: TeamMember): LeaveStep => {
  const others = team.members.filter((m) => m.accountId !== me.accountId);
  if (!isFullOwner(me.permissions) || others.some((m) => isFullOwner(m.permissions))) return { kind: "ready" };
  return others.length === 0 ? { kind: "alone" } : { kind: "choose-owner", from: others };
};

/** "You lose access to its 2 projects. The code on this Mac stays." (`count`: the ones known here). */
export const leaveBody = (count: number): string =>
  `You lose access to ${count === 0 ? "its projects" : count === 1 ? "its project" : `its ${count} projects`}. The code on this Mac stays.`;

export const roleLabel = (role: RolePreset | "custom"): string => ROLE_LABELS[role];

/** "5 members · you are the owner" (design: the organization's header line). */
export const teamLine = (team: Team): string => {
  const pending = team.invites.filter((i) => i.status === "pending").length;
  const you = team.role === "custom" ? "you have custom access" : `you are ${team.role === "admin" || team.role === "owner" ? "an" : "a"} ${ROLE_LABELS[team.role].toLowerCase()}`;
  return [plural(team.members.length, "member", "members"), ...(pending > 0 ? [`${pending} invited`] : []), you].join(" · ");
};

/** The projects anyone in the team was given or invited to: what an invite can offer. */
export const teamProjectsOf = (team: Team): TeamProject[] => {
  const seen = new Map<string, TeamProject>();
  for (const p of [...team.members.flatMap((m) => m.projects), ...team.invites.flatMap((i) => i.projects)]) {
    const key = `${p.hostId}\u0000${p.projectId}`;
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * What an invite can offer: the projects read from the team's hosts first (their current names),
 * then any the team already names that no host listed (a host asleep or not reachable now), each
 * once, by name.
 */
export const offerableProjects = (fromHosts: readonly TeamProject[], known: readonly TeamProject[]): TeamProject[] => {
  const seen = new Map<string, TeamProject>();
  for (const p of [...fromHosts, ...known]) {
    const key = `${p.hostId}\u0000${p.projectId}`;
    if (!seen.has(key)) seen.set(key, { hostId: p.hostId, projectId: p.projectId, name: p.name });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
};

/** What a member may reach: every project (a full owner), the projects given, or none yet. */
export const projectsLine = (permissions: readonly string[], projects: readonly TeamProject[]): string =>
  isFullOwner(permissions) ? "Every project" : projects.length === 0 ? "No projects yet" : projects.map((p) => p.name).join(", ");

/** When a waiting invite was last sent: "Invited today", "Invited 2 days ago". */
export const invitedAgo = (sentAtS: number | null, nowMs: number): string => {
  if (sentAtS === null) return "Invited";
  const days = Math.floor((nowMs - sentAtS * 1000) / 86_400_000);
  return days < 1 ? "Invited today" : days === 1 ? "Invited yesterday" : `Invited ${days} days ago`;
};

/** "Furkan (you)" for the signed-in account, else the email. */
export const memberName = (member: TeamMember, myEmail: string | null): string => {
  const email = member.email ?? member.accountId;
  return myEmail !== null && member.email !== null && member.email.toLowerCase() === myEmail.toLowerCase() ? `${email} (you)` : email;
};

export const isMe = (member: TeamMember, myEmail: string | null): boolean =>
  myEmail !== null && member.email !== null && member.email.toLowerCase() === myEmail.toLowerCase();

/** A plain email shape check before the Worker's own. */
export const looksLikeEmail = (value: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

/** The team's agent rules (Cloud 4d policy) as rows: what agents may run and which settings it fixes. */
export const policyRows = (policy: TeamPolicyView | undefined): { readonly label: string; readonly value: string }[] => {
  if (policy === undefined) return [];
  const locked = policy.locked.filter(isLockableSetting).map((k) => LOCKABLE_SETTINGS[k].label);
  return [
    { label: "Models agents may run", value: policy.allowedModels === null ? "Any model" : policy.allowedModels.join(", ") },
    { label: "Oldest Aftermath allowed", value: policy.minAppVersion ?? "Any version" },
    { label: "Settings the organization fixes", value: locked.length === 0 ? "None" : locked.join(", ") },
  ];
};

/** P8c: when an invite link stops working, in words: "expires in 7 days", "expires in 5 hours". */
export const linkExpiresIn = (expiresAtS: number, nowMs: number): string => {
  const left = expiresAtS * 1000 - nowMs;
  if (left <= 0) return "expired";
  const hours = Math.floor(left / 3_600_000);
  if (hours < 1) return "expires in under an hour";
  if (hours < 48) return `expires in ${plural(hours, "hour", "hours")}`;
  return `expires in ${plural(Math.round(hours / 24), "day", "days")}`;
};

/** The invite link row's second line: "Joins as a Member · expires in 7 days · used twice". */
export const inviteLinkLine = (link: { readonly role: RolePreset | "custom"; readonly expiresAt: number; readonly uses: number }, nowMs: number): string => {
  const used = link.uses === 0 ? "" : ` · used ${link.uses === 1 ? "once" : link.uses === 2 ? "twice" : `${link.uses} times`}`;
  return `Joins as a ${ROLE_LABELS[link.role]} · ${linkExpiresIn(link.expiresAt, nowMs)}${used}`;
};
