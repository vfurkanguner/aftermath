import type { AllowedFolder, OrphanWorktree } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { ConfirmDialog } from "../confirm-dialog";
import { HINT } from "./rows";

/*
 * Two lists in the sheet's Advanced groups (once small dialogs of their own): the orphaned
 * worktrees (Worktrees) and the folders agents may write (Agents › More). Each is one setting row
 * holding its list; it loads when the sheet opens.
 */

const ORPHAN_COPY = {
  title: "Orphaned worktrees",
  intro: "Left by deleted cards. The branch is kept unless you ask.",
  empty: "None.",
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

/**
 * "Orphaned worktrees" (`board-orphans`): worktrees of deleted cards, removed with the same guarded
 * flow as a card's own (no `--force` unless the owner confirms the discard; the branch deleted with
 * `-d` only when ticked).
 */
export function OrphanWorktreesList({ projectId }: { projectId: string }) {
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
    void load();
  }, [load]);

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

  return (
    <>
      <div data-slot="setting-row" data-testid="board-orphans" data-settings-group="orphans" className="flex flex-col gap-1.5 px-3.5 py-2.5">
          <span className="flex flex-col gap-0.5">
            <span className="text-ui-base text-text">{ORPHAN_COPY.title}</span>
            <span className={HINT}>{ORPHAN_COPY.intro}</span>
          </span>
          {error !== null ? (
            <p role="alert" className="text-ui-sm text-danger">
              {error}
            </p>
          ) : rows === null ? null : rows.length === 0 ? (
            <p data-testid="board-orphans-empty" className={HINT}>
              {ORPHAN_COPY.empty}
            </p>
          ) : (
            <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
              {rows.map((w) => (
                <li
                  key={w.id}
                  data-testid="board-orphan"
                  data-worktree-id={w.id}
                  data-state={w.state}
                  className="flex items-center gap-3 rounded-md bg-s3-fill px-3 py-1.5"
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
      </div>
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
  title: "Folders agents can write",
  intro: "Without asking. Added from an approval's \"Always allow this folder\".",
  empty: "None yet.",
  remove: "Remove",
  loadFailed: "Could not load the allowed folders.",
} as const;

/** "Allowed folders" (`board-allowed-folders`): the folders remembered for the project, each removable. */
export function AllowedFoldersList({ projectId }: { projectId: string }) {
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
    void load();
  }, [load]);

  const remove = async (path: string): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.RemoveAllowedFolder({ projectId, path }));
    setBusy(false);
    if (!r.ok) setError(actionErrorCopy(r.error));
    else await load();
  };

  return (
    <div data-slot="setting-row" data-testid="board-allowed-folders" data-settings-group="folders" className="flex flex-col gap-1.5 px-3.5 py-2.5">
        <span className="flex flex-col gap-0.5">
          <span className="text-ui-base text-text">{FOLDERS_COPY.title}</span>
          <span className={HINT}>{FOLDERS_COPY.intro}</span>
        </span>
        {error !== null ? (
          <p role="alert" className="text-ui-sm text-danger">
            {error}
          </p>
        ) : null}
        {rows === null ? null : rows.length === 0 ? (
          <p data-testid="board-allowed-folders-empty" className={HINT}>
            {FOLDERS_COPY.empty}
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
            {rows.map((f) => (
              <li key={f.path} data-testid="board-allowed-folder" data-path={f.path} className="flex items-center gap-3 rounded-md bg-s3-fill px-3 py-1.5">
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
    </div>
  );
}
