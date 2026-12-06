import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useState } from "react";

/*
 * Git panel §8: the Source Control dock panel (`scm:<projectId>`). Like the board, this file is the
 * only one the dock imports: the panel body (and the diff renderer it pulls in) is a separate chunk
 * loaded on first open, so the chat-only first paint does not grow.
 */

type BodyModule = typeof import("./scm-panel-body");

let loaded: BodyModule | null = null;
let loading: Promise<BodyModule> | null = null;
const loadBody = (): Promise<BodyModule> => {
  loading ??= import("./scm-panel-body").then(
    (m) => (loaded = m),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
};

function useBody(): { Body: BodyModule["ScmPanelBody"] | null; failed: boolean; retry: () => void } {
  const [mod, setMod] = useState(loaded);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (mod !== null) return;
    let alive = true;
    setFailed(false);
    loadBody().then(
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
  return { Body: mod?.ScmPanelBody ?? null, failed, retry: () => setAttempt((n) => n + 1) };
}

function ScmPanelShell({ projectId, visible }: { projectId: string; visible: boolean }) {
  const { Body, failed, retry } = useBody();
  if (Body !== null) return <Body projectId={projectId} visible={visible} />;
  return (
    <div data-testid="scm-panel" data-project-id={projectId} data-state="loading" className="flex h-full min-h-0 flex-col bg-bg">
      {failed ? (
        <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-text-muted">
          <span>Could not load Source Control</span>
          <button type="button" onClick={retry} className="h-7 rounded-md bg-surface-2 px-3 text-[12px] text-text hover:bg-surface">
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The `scm` dock panel of one project. */
export function ScmPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const params = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const [visible, setVisible] = useState(props.api.isVisible);
  useEffect(() => {
    setVisible(props.api.isVisible);
    const sub = props.api.onDidVisibilityChange((e) => setVisible(e.isVisible));
    return () => sub.dispose();
  }, [props.api]);
  if (params?.kind !== "scm") return null;
  return <ScmPanelShell key={params.projectId} projectId={params.projectId} visible={visible} />;
}
