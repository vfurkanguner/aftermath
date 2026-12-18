import type { AllowedFolder, OrphanWorktree } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { ConfirmDialog } from "../confirm-dialog";
import { type OpenSignal, useOpenSignal } from "../open-signal";

/*
 * The two lists the board settings open as their own small dialogs (from the sheet's Advanced rows
 * and the board's `…` menu): orphaned worktrees and the folders agents may write.
 */

const ORPHAN_COPY = {
  location: "Worktrees folder",
  title: "Orphaned worktrees",
  intro: "Worktrees of deleted cards. Their folders and branches stay until you remove them here; the branch is kept unless you ask.",
  empty: "No orphaned worktrees.",
  loadFailed: "Could not load the worktrees.",
  removeTitle: "Remove the worktree folder?",
  removeDirty: "The worktree has uncommitted or untracked changes. Removing it deletes them.",
  deleteBranch: "Also delete the branch (only if merged)",
  removed: "Worktree removed.",
  branchDeleted: "Worktree and branch removed.",
  branchKeptUnmerged: "Worktree removed. Branch kept: it has unmerged commits.",
  branchKeptCheckedOut: "Worktree removed. Branch kept: it is checked out elsewhere.",
  locked: "The worktree is locked, so it was not removed.",
  stopped: "The removal did not finish. The worktree may be half-deleted: remove it again.",
  alreadyRemoving: "This worktree is already being removed. Wait for it to finish.",
} as const;

const ORPHAN_STATE_LABEL: Readonly<Record<OrphanWorktree["state"], string>> = {
  active: "On disk",
  missing: "Folder missing",
  "removal-failed": "Removal did not finish",
  removing: "Removing…",
};

const basename = (path: string): string => path.split(/[\\/]/).filter((p) => p !== "").pop() ?? path;

type RemoveStep = { readonly id: string; readonly branch: string; readonly step: "confirm" | "dirty" } | null;

/** AFT-584: where this project's card and chat worktrees are made (`project.worktreesDir`). */
function WorktreesLocation({ projectId }: { projectId: string }) {
  const workspace = useWorkspace();
  const dir = workspace?.projects.find((e) => e.project.id === projectId)?.project.worktreesDir;
  if (dir === undefined) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-ui-sm text-text">{ORPHAN_COPY.location}</span>
      <code className="text-ui-sm break-all text-text-muted select-text">{dir}</code>
    </div>
  );
}

/**
 * "Orphaned worktrees" (`board-orphans`): worktrees of deleted cards, removed with the same guarded
 * flow as a card's own (no `--force` unless the owner confirms the discard; the branch deleted with
 * `-d` only when ticked).
 */
export function OrphanWorktrees({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<readonly OrphanWorktree[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [remove, setRemove] = useState<RemoveStep>(null);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<readonly OrphanWorktree[] | null> => {
    const r = await call((c) => c.ListOrphanWorktrees({ projectId }));
    if (r.ok) {
      setRows(r.value);
      setError(null);
      return r.value;
    }
    setError(ORPHAN_COPY.loadFailed);
    return null;
  }, [projectId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const run = async (force: boolean): Promise<void> => {
    if (remove === null) return;
    setBusy(true);
    const r = await call((c) => c.RemoveOrphanWorktree({ worktreeId: remove.id, force, deleteBranch }));
    setBusy(false);
    if (!r.ok) {
      const id = remove.id;
      setRemove(null);
      // The refreshed row decides the copy: half-deleted only when git had started deleting.
      const fresh = await load();
      const stopped = fresh?.some((w) => w.id === id && w.state === "removal-failed") ?? false;
      const removingNow = typeof r.error === "object" && r.error !== null && "reason" in r.error && r.error.reason === "removing";
      setNote(stopped ? ORPHAN_COPY.stopped : removingNow ? ORPHAN_COPY.alreadyRemoving : actionErrorCopy(r.error));
      return;
    }
    const result = r.value;
    if (result.refused === "dirty") {
      setRemove({ ...remove, step: "dirty" });
      return;
    }
    setRemove(null);
    setNote(
      result.refused === "locked"
        ? ORPHAN_COPY.locked
        : result.branchKept === "unmerged"
          ? ORPHAN_COPY.branchKeptUnmerged
          : result.branchKept === "checked-out"
            ? ORPHAN_COPY.branchKeptCheckedOut
            : result.branchDeleted
              ? ORPHAN_COPY.branchDeleted
              : ORPHAN_COPY.removed,
    );
    await load();
  };

  useOpenSignal(signal, () => {
    setNote(null);
    setOpen(true);
  });
  return (
    <>
      <Dialog open={open && remove === null} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-orphans" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{ORPHAN_COPY.title}</DialogTitle>
            <DialogDescription>{ORPHAN_COPY.intro}</DialogDescription>
          </DialogHeader>
          <WorktreesLocation projectId={projectId} />
          {error !== null ? (
            <p role="alert" className="text-ui-sm text-danger">
              {error}
            </p>
          ) : rows === null ? null : rows.length === 0 ? (
            <p data-testid="board-orphans-empty" className="text-ui-base text-text-muted">
              {ORPHAN_COPY.empty}
            </p>
          ) : (
            <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
              {rows.map((w) => (
                <li
                  key={w.id}
                  data-testid="board-orphan"
                  data-worktree-id={w.id}
                  data-state={w.state}
                  className="flex items-center gap-3 rounded-md border border-sidebar-line px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div data-testid="board-orphan-branch" className="truncate font-mono text-ui-sm text-text">
                      {w.branch}
                    </div>
                    <div className="truncate font-mono text-ui-xs text-text-muted">{`${basename(w.path)} · ${ORPHAN_STATE_LABEL[w.state]}`}</div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="board-orphan-remove"
                    disabled={busy || w.state === "removing"}
                    onClick={() => {
                      setDeleteBranch(false);
                      setNote(null);
                      setRemove({ id: w.id, branch: w.branch, step: "confirm" });
                    }}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {note !== null ? (
            <p data-testid="board-orphans-note" role="status" className="text-ui-sm text-text-muted">
              {note}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={remove?.step === "confirm"}
        title={ORPHAN_COPY.removeTitle}
        description={`The branch ${remove?.branch ?? ""} and its commits are kept.`}
        confirmLabel="Remove"
        busy={busy}
        testId="orphan-remove-dialog"
        onConfirm={() => void run(false)}
        onCancel={() => setRemove(null)}
      >
        <label className="flex items-center gap-2 text-ui-base text-text">
          <input type="checkbox" data-testid="orphan-delete-branch" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} />
          {ORPHAN_COPY.deleteBranch}
        </label>
      </ConfirmDialog>
      <ConfirmDialog
        open={remove?.step === "dirty"}
        title={ORPHAN_COPY.removeTitle}
        description={ORPHAN_COPY.removeDirty}
        confirmLabel="Discard changes and remove"
        danger
        busy={busy}
        testId="orphan-remove-dirty-dialog"
        onConfirm={() => void run(true)}
        onCancel={() => setRemove(null)}
      />
    </>
  );
}

const FOLDERS_COPY = {
  title: "Allowed folders",
  intro: "Agents in this project write here without asking. Card worktrees and .aftermath/ always ask.",
  empty: 'No folders yet. Choose "Always allow this folder" on an approval to add one.',
  remove: "Remove",
  loadFailed: "Could not load the allowed folders.",
} as const;

/** "Allowed folders" (`board-allowed-folders`): the folders remembered for the project, each removable. */
export function AllowedFolders({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<readonly AllowedFolder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    const r = await call((c) => c.ListAllowedFolders({ projectId }));
    if (r.ok) {
      setRows(r.value);
      setError(null);
      return;
    }
    setError(FOLDERS_COPY.loadFailed);
  }, [projectId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const remove = async (path: string): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.RemoveAllowedFolder({ projectId, path }));
    setBusy(false);
    if (!r.ok) setError(actionErrorCopy(r.error));
    else await load();
  };

  useOpenSignal(signal, () => {
    setRows(null);
    setError(null);
    setOpen(true);
  });
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
      <DialogContent data-testid="board-allowed-folders" className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{FOLDERS_COPY.title}</DialogTitle>
          <DialogDescription>{FOLDERS_COPY.intro}</DialogDescription>
        </DialogHeader>
        {error !== null ? (
          <p role="alert" className="text-ui-sm text-danger">
            {error}
          </p>
        ) : null}
        {rows === null ? null : rows.length === 0 ? (
          <p data-testid="board-allowed-folders-empty" className="text-ui-base text-text-muted">
            {FOLDERS_COPY.empty}
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {rows.map((f) => (
              <li key={f.path} data-testid="board-allowed-folder" data-path={f.path} className="flex items-center gap-3 rounded-md border border-sidebar-line px-3 py-2">
                <div className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text" title={f.path}>
                  {f.path}
                </div>
                <Button type="button" size="xs" variant="outline" data-testid="board-allowed-folder-remove" disabled={busy} onClick={() => void remove(f.path)}>
                  {FOLDERS_COPY.remove}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
