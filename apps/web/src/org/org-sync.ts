import type { Team } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { syncOrganizations } from "@/shell/workspace-store";

/** What the workspace menu keeps of each organization the account is in. */
export const syncTeams = (teams: readonly Pick<Team, "teamId" | "name" | "logo" | "members">[]): void =>
  syncOrganizations(teams.map((t) => ({ id: t.teamId, name: t.name, members: t.members.length, ...(t.logo === undefined ? {} : { logo: t.logo }) })));

/** Reads the account's organizations and brings the workspace menu up to date; a failure leaves it as it was. */
export const refreshOrganizations = async (): Promise<void> => {
  const r = await call((c) => c.GetTeams({}));
  if (r.ok && r.value !== null) syncTeams(r.value.teams);
};
