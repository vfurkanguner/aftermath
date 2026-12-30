import { addProjectAndOpen, openDraft } from "@/dock/dock-store";
import { askNewProject } from "@/repos/new-project-store";
import { PERSONAL_WORKSPACE, getWorkspaceState, selectWorkspace } from "./workspace-store";

const toPersonal = (): void => {
  if (getWorkspaceState().current !== PERSONAL_WORKSPACE.id) selectWorkspace(PERSONAL_WORKSPACE.id);
};

/**
 * Add project from the panel's Projects "+" (or ⌘K). A new project is a local board, and a local board lives
 * in Personal: from an organization the panel switches to Personal first, so the new project shows
 * up where it lives instead of vanishing.
 */
export const addLocalProject = (focusComposer = false): void => {
  toPersonal();
  void addProjectAndOpen(focusComposer);
};

/** A project of folders picked one by one: a thread can change every one of them. */
export const newProjectFromFolders = (): void => {
  toPersonal();
  void askNewProject({ kind: "folders" }).then((id) => {
    if (id !== null) openDraft(id, { focusComposer: true });
  });
};
