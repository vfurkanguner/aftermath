import { addProjectAndOpen } from "@/dock/dock-store";
import { PERSONAL_WORKSPACE, getWorkspaceState, selectWorkspace } from "./workspace-store";

/**
 * Add project from the panel's Projects "+" (or ⌘K). A new project is a local board, and a local board lives
 * in Personal: from an organization the panel switches to Personal first, so the new project shows
 * up where it lives instead of vanishing.
 */
export const addLocalProject = (focusComposer = false): void => {
  if (getWorkspaceState().current !== PERSONAL_WORKSPACE.id) {
    selectWorkspace(PERSONAL_WORKSPACE.id);
  }
  void addProjectAndOpen(focusComposer);
};
