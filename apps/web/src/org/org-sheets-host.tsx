import { useEffect, useRef } from "react";
import { useWorkspace } from "@/data/store";
import { lazyComponent } from "@/lib/lazy-component";
import { closeSettings } from "@/settings/settings-store";
import { useSignIn } from "@/settings/sign-in-section";
import { boardWorkspaceOf, PERSONAL_WORKSPACE, useWorkspaceState } from "@/shell/workspace-store";
import { closeOrgSheet, resumeAfterSignIn, useOrgSheets } from "./org-sheets";
import { refreshOrganizations } from "./org-sync";

const CreateOrgDialog = lazyComponent(() => import("./create-org-dialog").then((m) => m.CreateOrgDialog));
const ShareProjectSheet = lazyComponent(() => import("./share-project-sheet").then((m) => m.ShareProjectSheet));

/** Create an organization and Share a project (`org-sheets.ts`), mounted once at the app's root for this Mac's owner. */
export function OrgSheets() {
  const { sheet } = useOrgSheets();
  const { state: auth, loaded } = useSignIn();
  const workspaces = useWorkspaceState();
  const projects = useWorkspace()?.projects ?? [];
  const signedIn = auth.signedIn;
  const was = useRef<boolean | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const before = was.current;
    was.current = signedIn;
    if (!signedIn) return;
    // The organizations this account is in, also those made or joined on another Mac.
    void refreshOrganizations();
    if (before === false && resumeAfterSignIn()) closeSettings();
  }, [loaded, signedIn]);

  if (sheet === null) return null;
  const me = auth.signedIn && auth.name !== null ? { name: auth.name, ...(auth.email === null ? {} : { email: auth.email }) } : undefined;
  const local = projects.filter((p) => boardWorkspaceOf(workspaces, p.project.id).id === PERSONAL_WORKSPACE.id).map((p) => ({ id: p.project.id, name: p.project.name, path: p.project.path }));
  if (sheet.kind === "create") return <CreateOrgDialog open onOpenChange={(open) => (open ? undefined : closeOrgSheet())} {...(me === undefined ? {} : { me })} boards={local} />;
  return <ShareProjectSheet key={`${sheet.orgId ?? ""}:${sheet.projectId ?? ""}`} sheet={sheet} projects={local} onClose={closeOrgSheet} />;
}
