/*
 * Teams (cloud spec, UX decision 4; phase 4): permissions with meanings, roles only as presets.
 *
 * A person is given permissions, never a role: a role (Owner, Admin, Member, Viewer) is a preset the
 * UI offers, which expands to permissions when it is chosen and is never stored. What is stored is
 * the permissions themselves: per project for the project-scoped ones (a grant), per team for the
 * rest. A set that matches a preset exactly is shown with that preset's name; any other is "Custom".
 *
 * Every RPC that touches a project needs one project permission (`projectPermissionFor`): reading
 * needs `project.read`, anything that runs a command, changes a file or uses a connected account
 * needs `project.write`, and changing how the project's board runs needs `board.manage`.
 */

export const PROJECT_PERMISSIONS = ["project.read", "project.write", "board.manage"] as const;
export type ProjectPermission = (typeof PROJECT_PERMISSIONS)[number];

export const TEAM_PERMISSIONS = ["machines.manage", "members.manage", "billing"] as const;
export type TeamPermission = (typeof TEAM_PERMISSIONS)[number];

export const PERMISSIONS = [...PROJECT_PERMISSIONS, ...TEAM_PERMISSIONS] as const;
export type Permission = ProjectPermission | TeamPermission;

/** What each permission allows, in the words the invite's consent screen and the members list use. */
export const PERMISSION_MEANINGS: Readonly<Record<Permission, string>> = {
  "project.read": "Read the project's threads, cards and their results",
  "project.write": "Start agents that run commands, change files and use the connected accounts in the project",
  "board.manage": "Change how the project's board runs: its settings, presets, worktrees and deleting cards",
  "machines.manage": "Create, wake, put to sleep and remove the team's machines",
  "members.manage": "Invite and remove people and change what they may do",
  billing: "See and change the team's spend limits and billing",
};

export const ROLE_PRESETS = ["owner", "admin", "member", "viewer"] as const;
export type RolePreset = (typeof ROLE_PRESETS)[number];

const PRESETS: Readonly<Record<RolePreset, readonly Permission[]>> = {
  owner: PERMISSIONS,
  admin: ["project.read", "project.write", "board.manage", "machines.manage", "members.manage"],
  member: ["project.read", "project.write"],
  viewer: ["project.read"],
};

export const ROLE_LABELS: Readonly<Record<RolePreset | "custom", string>> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
  custom: "Custom",
};

const ORDER = new Map<string, number>(PERMISSIONS.map((p, i) => [p, i]));

export const isPermission = (value: unknown): value is Permission => typeof value === "string" && ORDER.has(value);

/**
 * A permission set as stored: known permissions only, each once, in a fixed order. Any project
 * permission implies `project.read` (one cannot write or manage what one cannot see), and
 * `board.manage` implies `project.write`.
 */
export const normalizePermissions = (permissions: Iterable<unknown>): Permission[] => {
  const set = new Set<Permission>();
  for (const p of permissions) if (isPermission(p)) set.add(p);
  if (set.has("board.manage")) set.add("project.write");
  if (set.has("project.write")) set.add("project.read");
  return [...set].sort((a, b) => ORDER.get(a)! - ORDER.get(b)!);
};

/** The permissions a preset expands to (a fresh array). */
export const expandRole = (role: RolePreset): Permission[] => normalizePermissions(PRESETS[role]);

/** The preset whose permissions are exactly `permissions`, or "custom". */
export const presetOf = (permissions: Iterable<unknown>): RolePreset | "custom" => {
  const key = normalizePermissions(permissions).join(" ");
  return ROLE_PRESETS.find((role) => expandRole(role).join(" ") === key) ?? "custom";
};

/** The project-scoped part of a set (what a per-project grant stores). */
export const projectPart = (permissions: Iterable<unknown>): ProjectPermission[] =>
  normalizePermissions(permissions).filter((p): p is ProjectPermission => (PROJECT_PERMISSIONS as readonly string[]).includes(p));

export const hasPermission = (permissions: Iterable<unknown>, need: Permission): boolean => normalizePermissions(permissions).includes(need);

/** Stored form: space-separated. */
export const encodePermissions = (permissions: Iterable<unknown>): string => normalizePermissions(permissions).join(" ");
export const decodePermissions = (stored: string | null | undefined): Permission[] =>
  normalizePermissions((stored ?? "").split(/\s+/).filter((p) => p !== ""));

/** What a grant made before permissions existed allows: everything a project grant could do then. */
export const LEGACY_GRANT_PERMISSIONS: readonly ProjectPermission[] = ["project.read", "project.write", "board.manage"];

/**
 * Project RPCs (access class `project`) that only read. Everything not listed here or in
 * `BOARD_MANAGE_TAGS` needs `project.write`: an RPC added later is refused to readers until someone
 * decides otherwise (fail closed).
 */
export const PROJECT_READ_TAGS: ReadonlySet<string> = new Set([
  "SubscribeThread",
  "GetDiffSummary",
  "GetDiff",
  "GetProjectHead",
  "GetProjectGitStatus",
  "WatchBoard",
  "WatchViewers",
  "GetCard",
  "GetCardWorkflow",
  "GetBoardWorkflow",
  "ListOrphanWorktrees",
  "GetBoardAutoPull",
  "GetTestSettings",
  "OpenTestReport",
  "GetBoardPresets",
  "GetBoardColumns",
  "GetBoardRules",
  "GetGoalSettings",
  "GrantMedia",
  "PreviewAttachment",
  "GrantHtmlRender",
  "GrantHtmlBlock",
  // A design, looked at with the others who have it open.
  "ListArtifacts",
  "GetArtifact",
  "GetDesign",
  "ReadDesignScreen",
  "WatchDesign",
  "WatchDesignStickies",
  "PointInDesign",
  "FindInDesign",
]);

/** Project RPCs that change how the project's board runs (`board.manage`). */
export const BOARD_MANAGE_TAGS: ReadonlySet<string> = new Set([
  "SetTestSettings",
  "SetBoardPresets",
  "SetUpE2e",
  "ResumeAllPaused",
  "DeleteCard",
  "RemoveWorktree",
  "RecreateWorktree",
  "RemoveOrphanWorktree",
]);

/** The project permission an RPC of access class `project` needs. */
export const projectPermissionFor = (tag: string): ProjectPermission =>
  PROJECT_READ_TAGS.has(tag) ? "project.read" : BOARD_MANAGE_TAGS.has(tag) ? "board.manage" : "project.write";

/**
 * The invite's consent screen: what accepting allows, plainly, for the projects chosen. Lines for
 * what is allowed first, then what is not.
 */
export const consentLines = (permissions: Iterable<unknown>, projectNames: readonly string[]): { allows: string[]; doesNotAllow: string[] } => {
  const set = normalizePermissions(permissions);
  const where = projectNames.length === 0 ? "no projects yet" : projectNames.join(", ");
  const allows: string[] = [];
  const doesNotAllow: string[] = [];
  if (set.includes("project.read")) allows.push(`Read cards, their results and shared threads in: ${where}`);
  if (set.includes("project.write")) {
    allows.push(`Run commands and change files on the team's machine in: ${where}`);
    allows.push("Use the accounts connected there (agents' API keys, GitHub) when starting agents");
  } else doesNotAllow.push("Run commands, change files or use connected accounts");
  if (set.includes("board.manage")) allows.push("Change board settings, remove worktrees and delete cards");
  for (const p of TEAM_PERMISSIONS) if (set.includes(p)) allows.push(PERMISSION_MEANINGS[p]);
  doesNotAllow.push("See projects you were not given");
  return { allows, doesNotAllow };
};
