import { useState } from "react";
import { ShareBoardButton } from "@/board/share/share-board-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { addLocalProject } from "@/shell/add-local-project";
import { useWorkspaceState } from "@/shell/workspace-store";
import type { OrgSheet } from "./org-sheets";

const COPY = {
  title: "Share a project",
  intro: (org: string | undefined) => (org === undefined ? "Pick the project to share." : `Pick the project ${org} should work on.`),
  noneYet: "You have no projects in Personal. Add one, then share it.",
  add: "Add a project",
  cancel: "Cancel",
} as const;

/** Share a project: which one (unless it was asked from a project), then the Share dialog on the organization. */
export function ShareProjectSheet({
  sheet,
  projects,
  onClose,
}: {
  readonly sheet: Extract<OrgSheet, { kind: "share" }>;
  /** The projects not in an organization yet. */
  readonly projects: readonly { readonly id: string; readonly name: string; readonly path: string }[];
  readonly onClose: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(sheet.projectId ?? null);
  const org = useWorkspaceState().organizations.find((o) => o.id === sheet.orgId);
  if (picked !== null) return <ShareBoardButton projectId={picked} signal={0} openAtOnce {...(sheet.orgId === undefined ? {} : { orgId: sheet.orgId })} onClosed={onClose} />;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="share-project-pick" className="flex max-h-5/6 flex-col sm:max-w-110">
        <DialogHeader>
          <DialogTitle>{COPY.title}</DialogTitle>
          <DialogDescription>{projects.length === 0 ? COPY.noneYet : COPY.intro(org?.name)}</DialogDescription>
        </DialogHeader>
        {projects.length === 0 ? null : (
          <div className="flex min-h-0 flex-col overflow-y-auto rounded-card border border-sidebar-line bg-surface p-1">
            {projects.map((p) => (
              <ListItem
                key={p.id}
                asChild
                data-testid="share-project-option"
                data-project-id={p.id}
                icon={<Icon name="folder" />}
                title={p.name}
                meta={<span className="font-mono">{p.path}</span>}
                trailing={<Icon name="chevronRight" size="sm" />}
                className="py-2"
              >
                <button type="button" onClick={() => setPicked(p.id)} />
              </ListItem>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" data-testid="share-project-cancel" onClick={onClose}>
            {COPY.cancel}
          </Button>
          {projects.length > 0 ? null : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="share-project-add"
              onClick={() => {
                onClose();
                addLocalProject();
              }}
            >
              <Icon name="add" size="sm" />
              {COPY.add}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
