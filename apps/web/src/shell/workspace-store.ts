import { parseOrgLogoDataUrl } from "@aftermath/contracts";
import { useCallback, useSyncExternalStore } from "react";

/*
 * Workspaces: Personal and organizations (Goal 5). The sidebar header's workspace
 * tile shows the current workspace and its menu switches between them.
 *
 * - Personal is always there, listed after the organizations. A local board (every project added
 *   on this Mac) lives in Personal: only you see it.
 * - An organization (Acme) holds the boards shared into it. Creating one ("Create an
 *   organization") and moving a board in ("Share board") are their own cards of the goal; they call
 *   `addOrganization` and `moveBoardToWorkspace` here.
 * - The sidebar panel shows the current workspace's boards only.
 *
 * Kept on this Mac (localStorage) like the sidebar's other picks; chats, worktrees, accounts and keys
 * never move with a workspace.
 */

export interface Workspace {
  readonly id: string;
  readonly name: string;
  /** An organization's workspace (shared boards, members); Personal is not one. */
  readonly organization: boolean;
  /** An organization's member count, you included (Settings › Organization keeps it). */
  readonly members?: number;
  /** An organization's address (`getaftermath.co/<address>`, used in invite links). */
  readonly address?: string;
  /** "Join by email domain": anyone signing in with an address at this domain joins as a Member. */
  readonly joinDomain?: string;
  /**
   * P8c: the organization's logo, a PNG, JPEG or WebP data URL of at most 64 KB (`org-logo.ts`):
   * picked in Create an organization, or the cloud organization's own (Settings › Organization).
   */
  readonly logo?: string;
}

/** What "Create an organization" adds besides the name. */
export interface OrganizationDetails {
  readonly address?: string;
  readonly joinDomain?: string;
  readonly members?: number;
  readonly logo?: string;
}

export const PERSONAL_WORKSPACE: Workspace = { id: "personal", name: "Personal", organization: false };

export interface WorkspaceState {
  /** The organizations this Mac knows, in the order they were added. */
  readonly organizations: readonly Workspace[];
  /** The current workspace's id (one that is gone reads as Personal). */
  readonly current: string;
  /** Board (project id) → the workspace it lives in. A board not listed is local: Personal. */
  readonly boards: Readonly<Record<string, string>>;
}

export const EMPTY_WORKSPACE_STATE: WorkspaceState = { organizations: [], current: PERSONAL_WORKSPACE.id, boards: {} };

const STORAGE_KEY = "aftermath.workspaces";

/** Every workspace, as the menu lists them (design: Sidebar.dc.html): the organizations, then Personal. */
export const workspacesOf = (state: WorkspaceState): readonly Workspace[] => [...state.organizations, PERSONAL_WORKSPACE];

/** The current workspace; an id that names no workspace is Personal. */
export const currentWorkspaceOf = (state: WorkspaceState): Workspace =>
  state.organizations.find((o) => o.id === state.current) ?? PERSONAL_WORKSPACE;

/** The workspace a board lives in: its organization, else Personal (a local board). */
export const boardWorkspaceOf = (state: WorkspaceState, projectId: string): Workspace => {
  const id = state.boards[projectId];
  return state.organizations.find((o) => o.id === id) ?? PERSONAL_WORKSPACE;
};

/** The projects that live in `workspaceId`, in their own order. */
export const projectsInWorkspace = <P extends { readonly project: { readonly id: string } }>(
  projects: readonly P[],
  state: WorkspaceState,
  workspaceId: string,
): readonly P[] => projects.filter((p) => boardWorkspaceOf(state, p.project.id).id === workspaceId);

/** How many of `projectIds` live in each workspace. */
export const boardCounts = (state: WorkspaceState, projectIds: readonly string[]): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>(workspacesOf(state).map((w) => [w.id, 0]));
  for (const id of projectIds) {
    const w = boardWorkspaceOf(state, id).id;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return counts;
};

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The menu's second line for a workspace (design copy): "Only you · 2 projects" for Personal,
 * "5 members · 2 projects" for an organization.
 */
export const workspaceDetail = (workspace: Workspace, boards: number): string => {
  const projects = boards === 0 ? "no projects" : plural(boards, "project", "projects");
  if (!workspace.organization) return `Only you · ${projects}`;
  return `${plural(Math.max(1, workspace.members ?? 1), "member", "members")} · ${projects}`;
};

/**
 * A workspace's letter: an organization's initial; Personal shows yours (the signed-in name, as
 * the design's "F"), else "P".
 */
export const workspaceLetter = (workspace: Workspace, personalName: string | null): string => {
  const source = workspace.organization ? workspace.name : (personalName?.trim() || workspace.name);
  return (source.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
};

/** Add project's tooltip: from an organization it says the new board is a local one, in Personal. */
export const addProjectHint = (inOrganization: boolean): string =>
  inOrganization ? "Add project (only on this Mac, in Personal)" : "Add project";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** An organization's optional details, each kept only when well formed (absent keys stay absent). */
const detailsOf = (o: { readonly members?: unknown; readonly address?: unknown; readonly joinDomain?: unknown; readonly logo?: unknown }): OrganizationDetails => {
  const members = typeof o.members === "number" && Number.isInteger(o.members) && o.members > 0 ? o.members : undefined;
  const address = nonEmpty(o.address);
  const joinDomain = nonEmpty(o.joinDomain);
  // Only a logo the app itself would store (a checked raster data URL): never an arbitrary URL.
  const logo = typeof o.logo === "string" && parseOrgLogoDataUrl(o.logo) !== null ? o.logo : undefined;
  return {
    ...(members === undefined ? {} : { members }),
    ...(address === undefined ? {} : { address }),
    ...(joinDomain === undefined ? {} : { joinDomain }),
    ...(logo === undefined ? {} : { logo }),
  };
};

/** Reads a stored state; anything malformed is dropped rather than trusted. */
export const parseWorkspaceState = (raw: string | null): WorkspaceState => {
  if (raw === null) return EMPTY_WORKSPACE_STATE;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return EMPTY_WORKSPACE_STATE;
  }
  if (!isRecord(data)) return EMPTY_WORKSPACE_STATE;
  const organizations: Workspace[] = [];
  if (Array.isArray(data.organizations)) {
    for (const o of data.organizations) {
      if (!isRecord(o) || typeof o.id !== "string" || typeof o.name !== "string") continue;
      const name = o.name.trim();
      if (o.id === "" || o.id === PERSONAL_WORKSPACE.id || name === "") continue;
      if (organizations.some((x) => x.id === o.id)) continue;
      organizations.push({ id: o.id, name, organization: true, ...detailsOf(o) });
    }
  }
  const known = new Set(organizations.map((o) => o.id));
  const boards: Record<string, string> = {};
  if (isRecord(data.boards)) {
    for (const [project, ws] of Object.entries(data.boards)) {
      if (typeof ws === "string" && known.has(ws)) boards[project] = ws;
    }
  }
  const current = typeof data.current === "string" && known.has(data.current) ? data.current : PERSONAL_WORKSPACE.id;
  return { organizations, current, boards };
};

const read = (): WorkspaceState => {
  try {
    return parseWorkspaceState(localStorage.getItem(STORAGE_KEY));
  } catch {
    return EMPTY_WORKSPACE_STATE;
  }
};

let state: WorkspaceState = read();
const listeners = new Set<() => void>();

const write = (next: WorkspaceState): void => {
  state = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the change still holds for this session.
  }
  for (const l of listeners) l();
};

export const getWorkspaceState = (): WorkspaceState => state;

/** Switches to a workspace; an unknown id is ignored. */
export const selectWorkspace = (id: string): void => {
  if (id === state.current) return;
  if (!workspacesOf(state).some((w) => w.id === id)) return;
  write({ ...state, current: id });
};

/** Adds an organization (the "Create an organization" flow) and returns it. */
export const addOrganization = (name: string, id: string = crypto.randomUUID(), details: OrganizationDetails = {}): Workspace => {
  const trimmed = name.trim();
  if (trimmed === "") throw new Error("An organization needs a name.");
  const existing = state.organizations.find((o) => o.id === id);
  if (existing !== undefined) return existing;
  const org: Workspace = { id, name: trimmed, organization: true, ...detailsOf(details) };
  write({ ...state, organizations: [...state.organizations, org] });
  return org;
};

/** Sets (or, with null, clears) an organization's logo; an invalid logo or unknown id is ignored. */
export const setOrganizationLogo = (id: string, logo: string | null): void => {
  if (logo !== null && parseOrgLogoDataUrl(logo) === null) return;
  const org = state.organizations.find((o) => o.id === id);
  if (org === undefined || (org.logo ?? null) === logo) return;
  const { logo: _old, ...rest } = org;
  const next: Workspace = logo === null ? rest : { ...rest, logo };
  write({ ...state, organizations: state.organizations.map((o) => (o.id === id ? next : o)) });
};

/**
 * UI v3 (P8e), Settings' "Move to the cloud": an organization made on this Mac only takes its cloud
 * organization's id. Its boards and, when it is current, the current pick follow it. Unknown `from`,
 * or a `to` already taken, changes nothing.
 */
export const relinkOrganization = (from: string, to: string): void => {
  if (from === to || to === "" || to === PERSONAL_WORKSPACE.id) return;
  if (!state.organizations.some((o) => o.id === from) || state.organizations.some((o) => o.id === to)) return;
  const boards: Record<string, string> = {};
  for (const [project, ws] of Object.entries(state.boards)) boards[project] = ws === from ? to : ws;
  write({
    organizations: state.organizations.map((o) => (o.id === from ? { ...o, id: to } : o)),
    current: state.current === from ? to : state.current,
    boards,
  });
};

/** An organization as the cloud lists it for the signed-in account. */
export interface CloudOrganization {
  readonly id: string;
  readonly name: string;
  readonly members: number;
  readonly logo?: string;
}

/**
 * The account's organizations as the cloud has them: ones this Mac did not know are added (joined on
 * another Mac, or by an email invite), the others take the cloud's name, member count and logo. One
 * made on this Mac only, under the same name, is left for "Move to the cloud". None is ever removed.
 */
export const syncOrganizations = (cloud: readonly CloudOrganization[]): void => {
  const known = new Map(state.organizations.map((o) => [o.id, o] as const));
  const next = state.organizations.map((o): Workspace => {
    const c = cloud.find((x) => x.id === o.id);
    if (c === undefined) return o;
    const { logo: _logo, members: _members, ...rest } = o;
    return { ...rest, name: c.name.trim() || o.name, ...detailsOf({ members: c.members, logo: c.logo }) };
  });
  for (const c of cloud) {
    const name = c.name.trim();
    if (known.has(c.id) || name === "" || c.id === PERSONAL_WORKSPACE.id) continue;
    if (state.organizations.some((o) => o.name === name && !cloud.some((x) => x.id === o.id))) continue;
    next.push({ id: c.id, name, organization: true, ...detailsOf({ members: c.members, logo: c.logo }) });
  }
  if (JSON.stringify(next) !== JSON.stringify(state.organizations)) write({ ...state, organizations: next });
};

/** Takes an organization off this Mac's list; its projects are Personal again. Unknown ids are ignored. */
export const removeOrganization = (id: string): void => {
  if (!state.organizations.some((o) => o.id === id)) return;
  write({
    organizations: state.organizations.filter((o) => o.id !== id),
    current: state.current === id ? PERSONAL_WORKSPACE.id : state.current,
    boards: Object.fromEntries(Object.entries(state.boards).filter(([, ws]) => ws !== id)),
  });
};

/** A project shared to (or joined in) an organization lives there from now on, and the panel follows it. */
export const followIntoOrganization = (projectId: string, org: { readonly id: string; readonly name: string }): void => {
  addOrganization(org.name, org.id);
  moveBoardToWorkspace(projectId, org.id);
  selectWorkspace(org.id);
};

/** Moves a board into a workspace (sharing it into an organization, or back to Personal). */
export const moveBoardToWorkspace = (projectId: string, workspaceId: string): void => {
  const boards = { ...state.boards };
  if (workspaceId === PERSONAL_WORKSPACE.id) delete boards[projectId];
  else if (state.organizations.some((o) => o.id === workspaceId)) boards[projectId] = workspaceId;
  else return;
  write({ ...state, boards });
};

/** Test seam: replaces the state as if it had been read from storage. */
export const resetWorkspaceStateForTests = (next: WorkspaceState = EMPTY_WORKSPACE_STATE): void => {
  state = next;
  for (const l of listeners) l();
};

export const useWorkspaceState = (): WorkspaceState =>
  useSyncExternalStore(
    useCallback((l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }, []),
    () => state,
  );
