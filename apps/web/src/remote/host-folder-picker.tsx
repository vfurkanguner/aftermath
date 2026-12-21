import type { HostDirectory } from "@aftermath/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { isRemoteWindow, remoteHost } from "./remote-config";

interface PendingRequest {
  readonly resolve: (path: string | null) => void;
}

let pending: PendingRequest | null = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => pending;

/**
 * Picks a folder on the target machine of this window (AFT-635):
 * - Local window: opens the macOS native folder dialog (`window.aftermathShell.pickFolder`).
 * - Remote host window: opens `<HostFolderPickerHost />` backed by the host's `ListHostDirectory` RPC,
 *   so paths chosen for AddProject, DuplicateBoard, and Sandbox extraWritePaths belong to the host.
 */
export const pickFolderForHost = async (
  opts: {
    readonly isRemote?: () => boolean;
    readonly localPick?: () => Promise<string | null> | undefined;
  } = {},
): Promise<string | null> => {
  const remote = opts.isRemote ? opts.isRemote() : isRemoteWindow();
  if (!remote) {
    const picked = await (opts.localPick ? opts.localPick() : window.aftermathShell?.pickFolder());
    return picked ?? null;
  }
  return new Promise<string | null>((resolve) => {
    if (pending !== null) pending.resolve(null);
    pending = { resolve };
    notify();
  });
};

const finish = (path: string | null) => {
  const current = pending;
  pending = null;
  notify();
  current?.resolve(path);
};

/**
 * Modal dialog mounted once in `App` for picking a directory on a paired Mac or Linux host
 * using `ListHostDirectory`.
 */
export function HostFolderPickerHost() {
  const req = useSyncExternalStore(subscribe, snapshot);
  const open = req !== null;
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
    if (!open) {
      setDir(null);
      setPathInput("");
      setError(null);
      return;
    }
    void load();
  }, [open]);

  if (!open) return null;

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : finish(null))}>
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
            <Button type="button" variant="quiet" size="sm" data-testid="host-folder-cancel" onClick={() => finish(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="host-folder-select"
              disabled={loading || dir === null}
              onClick={() => finish(dir?.path ?? null)}
            >
              Choose this folder
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
