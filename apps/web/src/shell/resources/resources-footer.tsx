import type { SpaceScan } from "@aftermath/contracts";
import { useState } from "react";
import { requestBoardDialog } from "@/board/board-dialog-request";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { openBoard } from "@/dock/dock-store";
import { formatBytes } from "./resources-model";

/*
 * The popover's footer. "Clean up workspaces ›" leads to the cleanup the app already has: each
 * project's board › Orphaned worktrees (one project: straight there; several: a list of them).
 * "Space · Scan · Review" measures every workspace's card worktrees, e2e artifacts and test reports
 * on demand (`ScanWorkspaceSpace`) and lists them.
 */

const FOOTER_ROW = "flex h-10 items-center gap-2 px-4 text-ui-sm";

const openCleanup = (projectId: string): void => {
  openBoard(projectId);
  requestBoardDialog(projectId, "orphans");
};

export function ResourcesFooter({ onNavigate }: { readonly onNavigate: () => void }) {
  const workspace = useWorkspace();
  const projects = (workspace?.projects ?? []).map((e) => e.project);
  const [choosing, setChoosing] = useState(false);
  const [scan, setScan] = useState<SpaceScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reviewing, setReviewing] = useState(false);

  const runScan = (): void => {
    setScanning(true);
    setFailed(false);
    void call((c) => c.ScanWorkspaceSpace({})).then((r) => {
      setScanning(false);
      if (r.ok) setScan(r.value);
      else setFailed(true);
    });
  };

  const cleanUp = (): void => {
    const only = projects.length === 1 ? projects[0] : undefined;
    if (only !== undefined) {
      openCleanup(only.id);
      onNavigate();
      return;
    }
    setChoosing((v) => !v);
  };

  const status = scanning ? "Scanning…" : failed ? "Scan failed" : scan === null ? "Not scanned" : formatBytes(scan.totalBytes);

  return (
    <footer className="flex flex-col border-t border-border py-1">
      <button
        type="button"
        data-testid="resources-cleanup"
        aria-expanded={projects.length > 1 ? choosing : undefined}
        onClick={cleanUp}
        className={`${FOOTER_ROW} cursor-pointer text-text outline-none hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/60`}
      >
        <Icon name="folder" size="sm" className="text-text-muted" />
        <span className="flex-1 text-left">Clean up workspaces</span>
        <Icon name={choosing ? "chevronDown" : "chevronRight"} size="sm" className="text-text-muted" />
      </button>
      {choosing ? (
        <ul aria-label="Workspaces" className="flex flex-col pb-1">
          {projects.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                data-testid={`resources-cleanup-${p.id}`}
                onClick={() => {
                  openCleanup(p.id);
                  onNavigate();
                }}
                className="flex h-8 w-full cursor-pointer items-center gap-2 pr-4 pl-10 text-ui-sm text-text-muted outline-none hover:bg-surface hover:text-text focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <span className="flex-1 truncate text-left">{p.name}</span>
                <span>Orphaned worktrees</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className={FOOTER_ROW}>
        <Icon name="disk" size="sm" className="text-text-muted" />
        <span className="text-text">Space</span>
        <span data-testid="resources-space-status" className="flex-1 truncate text-text-muted">
          {status}
        </span>
        <Button variant="ghost" size="xs" data-testid="resources-space-scan" disabled={scanning} onClick={runScan}>
          {scan === null ? "Scan" : "Rescan"}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          data-testid="resources-space-review"
          disabled={scan === null}
          aria-expanded={reviewing}
          onClick={() => setReviewing((v) => !v)}
        >
          Review
        </Button>
      </div>
      {reviewing && scan !== null ? (
        <ul aria-label="Space by folder" data-testid="resources-space-items" className="flex max-h-40 flex-col overflow-y-auto pb-1">
          {scan.items.length === 0 ? <li className="px-4 py-2 text-ui-sm text-text-muted">Nothing to clean up.</li> : null}
          {scan.items.map((item) => (
            <li key={`${item.projectId}:${item.kind}`} className="flex h-8 items-center gap-2 pr-4 pl-10 text-ui-sm" title={item.path}>
              <span className="flex-1 truncate text-text">
                {item.label} <span className="text-text-muted">· {item.projectName}</span>
              </span>
              <span className="font-mono text-ui-xs tabular-nums text-text">{formatBytes(item.bytes)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </footer>
  );
}
