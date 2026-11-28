import { MAX_RUNNING_MAX, MAX_RUNNING_MIN, type OrphanWorktree } from "@aftermath/contracts";
import { Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { actionErrorCopy, setMaxRunning } from "@/data/board";
import { call } from "@/data/connection";
import { ConfirmDialog } from "./confirm-dialog";

const STEP_CLASS =
  "flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text disabled:pointer-events-none disabled:opacity-40";

/**
 * The max running stepper (`board-settings`): agents allowed at once across every project.
 * Lowering it never stops anything; it only holds later starts in the queue.
 */
export function BoardSettings({ projectId, maxRunning }: { projectId: string; maxRunning: number }) {
  const [busy, setBusy] = useState(false);
  const change = (next: number): void => {
    if (busy || next < MAX_RUNNING_MIN || next > MAX_RUNNING_MAX) return;
    setBusy(true);
    void setMaxRunning(projectId, next).finally(() => setBusy(false));
  };
  return (
    <div
      data-testid="board-settings"
      role="group"
      aria-label="Agents running at once"
      title="Agents running at once, across every project"
      className="flex items-center gap-1 rounded-md border border-border px-1"
    >
      <span className="pl-1 text-[12px] text-text-muted">Max</span>
      <button
        type="button"
        data-testid="board-settings-dec"
        aria-label="Fewer agents at once"
        disabled={busy || maxRunning <= MAX_RUNNING_MIN}
        onClick={() => change(maxRunning - 1)}
        className={STEP_CLASS}
      >
        <Minus className="size-3.5" aria-hidden="true" />
      </button>
      <span
        data-testid="board-settings-value"
        aria-live="polite"
        className="min-w-4 text-center text-[12px] text-text tabular-nums"
      >
        {maxRunning}
      </span>
      <button
        type="button"
        data-testid="board-settings-inc"
        aria-label="More agents at once"
        disabled={busy || maxRunning >= MAX_RUNNING_MAX}
        onClick={() => change(maxRunning + 1)}
        className={STEP_CLASS}
      >
        <Plus className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

const ORPHAN_COPY = {
  open: "Orphaned worktrees",
  title: "Orphaned worktrees",
  intro:
    "Worktrees of deleted cards. Their folders and branches stay until you remove them here; the branch and its commits are kept unless you ask.",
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

/**
 * The board settings' "Orphaned worktrees" list (`board-orphans`): worktrees of deleted cards,
 * removed with the same guarded flow as a card's own (no `--force` unless the owner confirms
 * the discard; the branch deleted with `-d` only when ticked).
 */
export function OrphanWorktrees({ projectId }: { projectId: string }) {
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

  return (
    <>
      <button
        type="button"
        data-testid="board-orphans-open"
        onClick={() => {
          setNote(null);
          setOpen(true);
        }}
        className="h-6 rounded-md border border-border px-2 text-[12px] text-text-muted hover:bg-surface-2 hover:text-text"
      >
        {ORPHAN_COPY.open}
      </button>
      <Dialog open={open && remove === null} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-orphans" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{ORPHAN_COPY.title}</DialogTitle>
            <DialogDescription>{ORPHAN_COPY.intro}</DialogDescription>
          </DialogHeader>
          {error !== null ? (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          ) : rows === null ? null : rows.length === 0 ? (
            <p data-testid="board-orphans-empty" className="text-[13px] text-text-muted">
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
                  className="flex items-center gap-3 rounded-md border border-border px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div data-testid="board-orphan-branch" className="truncate font-mono text-[12px] text-text">
                      {w.branch}
                    </div>
                    <div className="truncate font-mono text-[11px] text-text-muted">
                      {`${basename(w.path)} · ${ORPHAN_STATE_LABEL[w.state]}`}
                    </div>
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
            <p data-testid="board-orphans-note" role="status" className="text-[12px] text-text-muted">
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
        <label className="flex items-center gap-2 text-[13px] text-text">
          <input
            type="checkbox"
            data-testid="orphan-delete-branch"
            checked={deleteBranch}
            onChange={(e) => setDeleteBranch(e.target.checked)}
          />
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
