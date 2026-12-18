import { addOrganization, moveBoardToWorkspace, selectWorkspace, type Workspace } from "@/shell/workspace-store";
import type { CreateOrgPlan } from "./create-org-plan";

/**
 * Makes the organization the Create an organization dialog planned, on this Mac: it joins the
 * workspace list with its address and join domain, the boards picked on the last step move into
 * it, and it becomes the current workspace ("Open Acme"). You are its only member until invites
 * can go out.
 */
export const createOrganization = (plan: CreateOrgPlan): Workspace => {
  const org = addOrganization(plan.name, undefined, {
    address: plan.address,
    members: 1,
    ...(plan.logo === undefined ? {} : { logo: plan.logo }),
    ...(plan.joinDomain === null ? {} : { joinDomain: plan.joinDomain }),
  });
  for (const board of plan.boards) moveBoardToWorkspace(board, org.id);
  selectWorkspace(org.id);
  return org;
};
