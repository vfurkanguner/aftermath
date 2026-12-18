import type { CreatedTeam, RolePreset, TeamRequestFailed } from "@aftermath/contracts";
import { call, type CallResult } from "@/data/connection";
import { addOrganization, getWorkspaceState, moveBoardToWorkspace, relinkOrganization, selectWorkspace, setOrganizationLogo, type Workspace } from "@/shell/workspace-store";
import type { CreateOrgPlan } from "./create-org-plan";

/*
 * Create an organization (UI v3 P8e): the organization is made in the cloud first (the auth Worker's
 * teams, as the signed-in account, its owner), then this Mac's workspace list takes it under the
 * cloud organization's id, so Settings › Organization, invites and the invite link all reach it.
 * Nothing is made on this Mac when the cloud says no or can't be reached. The address and "Join by
 * email domain" stay on this Mac (the cloud keeps neither yet).
 */

/** The cloud calls the flow makes; `call` in the app, a stand-in in tests. */
export interface OrgCloud {
  readonly createTeam: (name: string) => Promise<CallResult<CreatedTeam, unknown>>;
  readonly setTeamLogo: (teamId: string, logo: string) => Promise<CallResult<{ readonly logo: string | null }, unknown>>;
  readonly inviteToTeam: (teamId: string, email: string, role: RolePreset) => Promise<CallResult<{ readonly sent: boolean }, unknown>>;
}

export const appOrgCloud: OrgCloud = {
  createTeam: (name) => call((c) => c.CreateTeam({ name })),
  setTeamLogo: (teamId, logo) => call((c) => c.SetTeamLogo({ teamId, logo })),
  inviteToTeam: (teamId, email, role) => call((c) => c.InviteToTeam({ teamId, email, role, projects: [] })),
};

export const ORG_CLOUD_COPY = {
  signIn: "Sign in to Aftermath first. Organizations live in the cloud, so they need your account.",
  offline: "Aftermath's server could not be reached. Check your connection and try again.",
  disconnected: "This window lost its connection to Aftermath. Try again.",
  failed: "Something went wrong. Try again.",
  notMoved: (name: string) => `${name} was made in the cloud, but this Mac's copy couldn't move to it. It is in Settings › Organization.`,
  logoNotSaved: (why: string) => `The logo wasn't saved: ${why} Set it later in Settings › Organization.`,
} as const;

/** Why a cloud call failed, in the words the dialog shows; `signIn` when signing in fixes it. */
export const cloudFailureOf = (error: unknown): { readonly signIn: boolean; readonly message: string } => {
  const e = error as (Omit<Partial<TeamRequestFailed>, "_tag"> & { readonly _tag?: string }) | undefined;
  if (e?._tag === "Disconnected") return { signIn: false, message: ORG_CLOUD_COPY.disconnected };
  if (e?._tag === "TeamRequestFailed") {
    if (e.reason === "not-signed-in") return { signIn: true, message: ORG_CLOUD_COPY.signIn };
    if (e.reason === "unavailable") return { signIn: false, message: ORG_CLOUD_COPY.offline };
    const said = e.message?.trim();
    return { signIn: false, message: said === undefined || said === "" ? ORG_CLOUD_COPY.failed : said };
  }
  return { signIn: false, message: ORG_CLOUD_COPY.failed };
};

export type CloudOrgResult =
  | {
      readonly ok: true;
      readonly teamId: string;
      readonly name: string;
      /** The logo as the cloud keeps it (absent: none, or it was not saved). */
      readonly logo?: string;
      /** Why the logo was not saved; the organization is made all the same. */
      readonly logoProblem?: string;
    }
  | { readonly ok: false; readonly signIn: boolean; readonly message: string };

/** Makes the organization in the cloud, then its logo. A failed logo does not undo the organization. */
export const createCloudOrganization = async (input: { readonly name: string; readonly logo?: string }, cloud: OrgCloud = appOrgCloud): Promise<CloudOrgResult> => {
  const made = await cloud.createTeam(input.name.trim());
  if (!made.ok) return { ok: false, ...cloudFailureOf(made.error) };
  const { teamId, name } = made.value;
  if (input.logo === undefined) return { ok: true, teamId, name };
  const logo = await cloud.setTeamLogo(teamId, input.logo);
  if (!logo.ok) return { ok: true, teamId, name, logoProblem: ORG_CLOUD_COPY.logoNotSaved(cloudFailureOf(logo.error).message) };
  return { ok: true, teamId, name, ...(logo.value.logo === null ? {} : { logo: logo.value.logo }) };
};

/**
 * This Mac's workspace for a cloud organization just made: its id is the cloud's, with the address
 * and join domain the dialog picked. Not current yet (`openOrganization` does that).
 */
export const linkLocalOrganization = (
  made: { readonly teamId: string; readonly name: string; readonly logo?: string },
  plan: Pick<CreateOrgPlan, "address" | "joinDomain">,
): Workspace =>
  addOrganization(made.name, made.teamId, {
    address: plan.address,
    members: 1,
    ...(made.logo === undefined ? {} : { logo: made.logo }),
    ...(plan.joinDomain === null ? {} : { joinDomain: plan.joinDomain }),
  });

/** The dialog's end: the boards picked move in and the organization becomes current ("Open Acme"). */
export const openOrganization = (id: string, boards: readonly string[]): void => {
  for (const board of boards) moveBoardToWorkspace(board, id);
  selectWorkspace(id);
};

/** The invites typed on the dialog's invite step, sent one by one; the ones that failed, with why. */
export const sendOrgInvites = async (
  teamId: string,
  invites: readonly { readonly email: string; readonly role: RolePreset }[],
  cloud: OrgCloud = appOrgCloud,
): Promise<{ readonly sent: readonly string[]; readonly failed: readonly { readonly email: string; readonly message: string }[] }> => {
  const sent: string[] = [];
  const failed: { email: string; message: string }[] = [];
  for (const invite of invites) {
    const r = await cloud.inviteToTeam(teamId, invite.email, invite.role);
    if (r.ok) sent.push(invite.email);
    else failed.push({ email: invite.email, message: cloudFailureOf(r.error).message });
  }
  return { sent, failed };
};

/**
 * Settings' "Move to the cloud" for an organization made on this Mac before organizations lived in
 * the cloud: the cloud organization is made under its name (and logo), then the workspace takes its
 * id, boards and all. Nothing changes here when the cloud says no.
 */
export const moveOrganizationToCloud = async (workspace: Workspace, cloud: OrgCloud = appOrgCloud): Promise<CloudOrgResult> => {
  const made = await createCloudOrganization({ name: workspace.name, ...(workspace.logo === undefined ? {} : { logo: workspace.logo }) }, cloud);
  if (!made.ok) return made;
  // Not moved (the workspace went meanwhile, or this Mac already knows that id): said, not hidden.
  if (getWorkspaceState().organizations.some((o) => o.id === made.teamId)) return { ok: false, signIn: false, message: ORG_CLOUD_COPY.notMoved(made.name) };
  relinkOrganization(workspace.id, made.teamId);
  if (!getWorkspaceState().organizations.some((o) => o.id === made.teamId)) return { ok: false, signIn: false, message: ORG_CLOUD_COPY.notMoved(made.name) };
  // The tile shows what the cloud keeps (no logo when it was not saved).
  setOrganizationLogo(made.teamId, made.logo ?? null);
  return made;
};
