import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { openScm } from "@/dock/dock-store";
import type { GitTab } from "./git-page";

/*
 * Git panel §8, UI v3: the project's Git page as a dock panel (`scm:<projectId>`, the Source
 * Control panel's id, kept so saved layouts still open it). Like the board, this file is the only
 * one the dock imports: the page (and the diff renderer it pulls in) is a separate chunk loaded on
 * first open, so the chat-only first paint does not grow. The sidebar footer's Git panel (`prs`)
 * shows the same page through `GitPageShell`.
 */

type PageModule = typeof import("./git-page");

let loaded: PageModule | null = null;
let loading: Promise<PageModule> | null = null;
const loadPage = (): Promise<PageModule> => {
  loading ??= import("./git-page").then(
    (m) => (loaded = m),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
};

function usePage(): { Page: PageModule["GitPage"] | null; failed: boolean; retry: () => void } {
  const [mod, setMod] = useState(loaded);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (mod !== null) return;
    let alive = true;
    setFailed(false);
    loadPage().then(
      (m) => {
        if (alive) setMod(m);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [mod, attempt]);
  return { Page: mod?.GitPage ?? null, failed, retry: () => setAttempt((n) => n + 1) };
}

/** One project's Git page, loaded on first use. */
export function GitPageShell({
  projectId,
  visible,
  initialTab,
  onPickProject,
}: {
  readonly projectId: string;
  readonly visible: boolean;
  readonly initialTab?: GitTab;
  readonly onPickProject: (projectId: string) => void;
}) {
  const { Page, failed, retry } = usePage();
  if (Page !== null)
    return <Page key={projectId} projectId={projectId} visible={visible} onPickProject={onPickProject} {...(initialTab === undefined ? {} : { initialTab })} />;
  return (
    <div data-testid="scm-panel" data-project-id={projectId} data-state="loading" className="flex h-full min-h-0 flex-col bg-bg">
      {failed ? (
        <EmptyState
          role="alert"
          className="h-full"
          icon="warning"
          title="Could not load Git"
          action={
            <Button type="button" size="sm" variant="secondary" onClick={retry}>
              Retry
            </Button>
          }
        />
      ) : null}
    </div>
  );
}

/** A dock panel's visibility, followed. */
export const usePanelVisible = (api: IDockviewPanelProps["api"]): boolean => {
  const [visible, setVisible] = useState(api.isVisible);
  useEffect(() => {
    setVisible(api.isVisible);
    const sub = api.onDidVisibilityChange((e) => setVisible(e.isVisible));
    return () => sub.dispose();
  }, [api]);
  return visible;
};

/** The `scm` dock panel of one project: its Git page; another repository opens its own panel. */
export function ScmPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const params = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const visible = usePanelVisible(props.api);
  if (params?.kind !== "scm") return null;
  return <GitPageShell projectId={params.projectId} visible={visible} onPickProject={openScm} />;
}
