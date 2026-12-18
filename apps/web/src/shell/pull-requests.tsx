import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useState } from "react";
import { EmptyState } from "@/components/ui/empty-state";
import { useWorkspace } from "@/data/store";
import { gitProjectOf } from "@/scm/git-view";
import { GitPageShell, usePanelVisible } from "@/scm/scm-panel";

/*
 * The sidebar footer's Git (`prs`, the UI v2 Pull requests panel's id, kept so saved layouts still
 * open it). UI v3: the Git page (scm/git-page.tsx) on its Pull requests tab, for the repository
 * picked last here (kept in local storage), else the workspace's first project.
 */

export const GIT_PROJECT_KEY = "aftermath.git.project";

const stored = (): string | null => {
  try {
    return window.localStorage.getItem(GIT_PROJECT_KEY);
  } catch {
    return null;
  }
};

export function PullRequestsPanel(props: Partial<IDockviewPanelProps>) {
  const workspace = useWorkspace();
  const ids = (workspace?.projects ?? []).map(({ project }) => project.id);
  const [picked, setPicked] = useState<string | null>(stored);
  const projectId = gitProjectOf(ids, picked);
  useEffect(() => {
    if (picked === null) return;
    try {
      window.localStorage.setItem(GIT_PROJECT_KEY, picked);
    } catch {
      // Private mode: the pick lasts for this panel only.
    }
  }, [picked]);
  if (projectId === null)
    return (
      <div data-testid="pull-requests" className="flex h-full min-h-0 flex-col bg-bg">
        <EmptyState className="h-full" icon="branch" title="No projects yet" description="Add a project to see its git here." />
      </div>
    );
  return props.api === undefined ? (
    <GitPageShell projectId={projectId} visible initialTab="pr" onPickProject={setPicked} />
  ) : (
    <VisibleShell api={props.api} projectId={projectId} onPickProject={setPicked} />
  );
}

function VisibleShell({ api, projectId, onPickProject }: { readonly api: IDockviewPanelProps["api"]; readonly projectId: string; readonly onPickProject: (id: string) => void }) {
  const visible = usePanelVisible(api);
  return <GitPageShell projectId={projectId} visible={visible} initialTab="pr" onPickProject={onPickProject} />;
}
