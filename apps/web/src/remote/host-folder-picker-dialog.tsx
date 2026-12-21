import type { HostDirectory } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { remoteHost } from "./remote-config";

export interface HostFolderPickerDialogProps {
  readonly onFinish: (path: string | null) => void;
}

export function HostFolderPickerDialog({ onFinish }: HostFolderPickerDialogProps) {
  const hostName = remoteHost()?.hostName ?? "Remote host";
  const [dir, setDir] = useState<HostDirectory | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (target?: string) => {
    setLoading(true);
    setError(null);
    const trimmed = target?.trim();
    const res = await call((c) => c.ListHostDirectory(trimmed ? { path: trimmed } : {}));
    setLoading(false);
    if (res.ok) {
      setDir(res.value);
      setPathInput(res.value.path);
    } else {
      setError(trimmed ? `Could not open folder: ${trimmed}` : "Could not list folders on the host.");
    }
  };

  useEffect(() => {
    void load();
  }, []);

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onFinish(null))}>
      <DialogContent
        data-testid="host-folder-picker"
        className="flex max-h-5/6 flex-col gap-0 overflow-hidden rounded-dialog border-0 bg-bg p-0 shadow-sheet ring-1 ring-sidebar-line sm:max-w-150"
      >
        <header className="flex shrink-0 flex-col gap-0.5 border-b border-sidebar-line px-5 py-4 pr-12">
          <DialogTitle className="text-ui-headline font-semibold">{`Choose folder on ${hostName}`}</DialogTitle>
          <DialogDescription className="text-ui-sm text-text-muted">
            Browse directories on this remote host.
          </DialogDescription>
        </header>

        <form
          className="flex shrink-0 items-center gap-2 border-b border-sidebar-line px-5 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            void load(pathInput);
          }}
        >
          <Button
            type="button"
            variant="quiet"
            size="sm"
            data-testid="host-folder-up"
            aria-label="Up one folder"
            disabled={loading || dir === null || dir.parent === null}
            onClick={() => (dir?.parent ? void load(dir.parent) : undefined)}
          >
            <Icon name="arrowUp" size="sm" aria-hidden="true" />
          </Button>
          <Input
            data-testid="host-folder-path"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="/path/on/host"
            aria-label="Host folder path"
            className="min-w-0 flex-1 font-mono text-ui-xs"
          />
          <Button type="submit" variant="quiet" size="sm" data-testid="host-folder-go" disabled={loading}>
            Go
          </Button>
        </form>

        <div className="flex min-h-56 flex-1 flex-col overflow-y-auto px-3 py-2">
          {error !== null ? (
            <div data-testid="host-folder-error" role="alert" className="px-2 py-2 text-ui-sm text-danger">
              {error}
            </div>
          ) : null}
          {loading && dir === null ? (
            <div className="px-2 py-4 text-ui-sm text-text-muted">Loading folders…</div>
          ) : dir !== null && dir.entries.length === 0 ? (
            <div className="px-2 py-4 text-ui-sm text-text-muted">No subfolders here.</div>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {(dir?.entries ?? []).map((entry) => (
                <li key={entry.path} className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="host-folder-entry"
                    data-path={entry.path}
                    data-git={entry.git ? "true" : "false"}
                    onClick={() => void load(entry.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm text-text hover:bg-s3-fill"
                  >
                    <Icon name={entry.git ? "branch" : "folder"} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    {entry.git ? (
                      <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-ui-xs text-text-muted">git</span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {dir?.truncated ? (
            <div className="px-2.5 py-1.5 text-ui-xs text-text-muted">
              Showing the first folders only; type a path above to jump directly.
            </div>
          ) : null}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-sidebar-line px-5 py-3">
          <span className="min-w-0 truncate font-mono text-ui-xs text-text-muted" title={dir?.path ?? ""}>
            {dir?.path ?? ""}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="quiet" size="sm" data-testid="host-folder-cancel" onClick={() => onFinish(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="host-folder-select"
              disabled={loading || dir === null}
              onClick={() => onFinish(dir?.path ?? null)}
            >
              Choose this folder
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
