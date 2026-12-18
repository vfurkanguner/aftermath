import type { ScmBranch, ScmCardTarget, ScmTarget, ScmWorktree } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { GitBar, GitCell, GitLabel, GitList, GitNote, GitRow, GitRowText } from "./git-ui";
import { diskSize, idleDays, idleWorktrees, pruneConfirmText, worktreeLabel } from "./git-view";

/*
 * UI v3 Git page, Worktrees (VSlackGitWorktrees): every git worktree of the project's repository
 * (`ScmWorktreeList`, with each one's dirty state), the main checkout first. A card's worktree
 * names its card and where it stands; Open shows that checkout's changes on this page. P8b: each
 * one's size on disk (`ScmWorktreeSizes`, read once the list is shown, cached on the server) and
 * their total; "Prune N idle" (after a confirmation naming them) removes the clean, unowned ones
 * unused for a week; "New worktree" checks out one of the owner's local branches in its own folder.
 */

/** Where a card's worktree stands, from its card's column and run. */
const cardState = (t: ScmCardTarget | undefined): { readonly text: string; readonly busy: boolean } | null => {
  if (t === undefined) return null;
  if (t.running) return { text: "Agent working", busy: true };
  const col = t.column.toLowerCase();
  return { text: col === "review" ? "In review" : col === "" ? "" : `${col[0]?.toUpperCase() ?? ""}${col.slice(1)}`, busy: false };
};

export function GitWorktrees({
  projectId,
  worktrees,
  error,
  targets,
  current,
  branches,
  busy,
  onOpen,
  onPrune,
  onAdd,
}: {
  readonly projectId: string;
  /** null while the first read runs. */
  readonly worktrees: ReadonlyArray<ScmWorktree> | null;
  readonly error: string | null;
  readonly targets: ReadonlyArray<ScmCardTarget>;
  /** The checkout the page shows now (its row's Open is off). */
  readonly current: ScmTarget;
  /** The local branches, for New worktree. */
  readonly branches: ReadonlyArray<ScmBranch>;
  readonly busy: boolean;
  readonly onOpen: (t: ScmTarget) => void;
  /** Runs the prune (the page re-reads the list after); resolves whether it ran. */
  readonly onPrune: (paths: ReadonlyArray<string>) => Promise<boolean>;
  readonly onAdd: (branch: string) => Promise<boolean>;
}) {
  const main = worktrees?.find((w) => w.isMain)?.path ?? null;
  const list = worktrees === null ? [] : [...worktrees].sort((a, b) => Number(b.isMain) - Number(a.isMain));
  const prunable = list.filter((w) => w.prunable).length;
  const idle = idleWorktrees(list);
  const [pruning, setPruning] = useState<ReadonlyArray<string> | null>(null);
  const [sizes, setSizes] = useState<ReadonlyMap<string, number | null>>(new Map());
  const now = useNow();
  // Sizes once the list is there (and again when its paths change); the server caches them.
  const pathsKey = list.map((w) => w.path).join("\0");
  useEffect(() => {
    if (pathsKey === "") return;
    let alive = true;
    void call((c) => c.ScmWorktreeSizes({ projectId })).then((r) => {
      if (alive && r.ok) setSizes(new Map(r.value.map((s) => [s.path, s.bytes])));
    });
    return () => {
      alive = false;
    };
  }, [projectId, pathsKey]);
  const total = list.reduce((n, w) => n + (sizes.get(w.path) ?? 0), 0);
  const checkedOut = useMemo(() => new Set(list.map((w) => w.branch).filter((b): b is string => b !== null)), [list]);
  const free = branches.filter((b) => !checkedOut.has(b.name) && !b.name.startsWith("aftermath/"));

  return (
    <div data-testid="git-worktrees" className="flex min-h-0 flex-1 flex-col">
      <GitBar>
        <span className="text-ui-sm text-s3-muted" data-testid="git-worktrees-summary">
          {list.length} {list.length === 1 ? "worktree" : "worktrees"}
          {total > 0 ? ` · ${diskSize(total)} on disk` : ""}
          {prunable > 0 ? ` · ${prunable} missing on disk` : ""}
        </span>
        <span className="flex-1" />
        {idle.length > 0 ? (
          <Button
            type="button"
            size="compact"
            variant="outline"
            data-testid="git-worktrees-prune"
            disabled={busy}
            onClick={() => setPruning(idle.map((w) => w.path))}
          >
            <Icon name="delete" size="sm" />
            Prune {idle.length} idle
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="compact" variant="outline" data-testid="git-worktrees-new" disabled={busy}>
              <Icon name="add" size="sm" />
              New worktree
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 min-w-56 overflow-auto">
            <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">
              {free.length === 0 ? "Every branch is checked out" : "Check out a branch in its own folder"}
            </DropdownMenuLabel>
            {free.map((b) => (
              <DropdownMenuItem key={b.name} data-testid="git-worktrees-new-branch" data-branch={b.name} onSelect={() => void onAdd(b.name)}>
                <Icon name="branch" size="sm" />
                <span className="truncate font-mono text-ui-sm">{b.name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </GitBar>
      {error !== null ? (
        <p role="alert" className="px-5 py-2 text-ui-sm text-status-danger">
          {error}
        </p>
      ) : null}
      {worktrees === null ? (
        error === null ? <GitNote>Reading worktrees…</GitNote> : null
      ) : (
        <GitList className="min-h-0 overflow-auto">
          {list.map((w) => {
            const target = w.cardId === null ? undefined : targets.find((t) => t.cardId === w.cardId);
            const state = cardState(target);
            const open: ScmTarget | null = w.isMain ? { kind: "project" } : target !== undefined ? { kind: "card", cardId: target.cardId } : null;
            const isCurrent = open !== null && (open.kind === "project" ? current.kind === "project" : current.kind === "card" && current.cardId === open.cardId);
            const size = sizes.get(w.path);
            return (
              <GitRow key={w.path} data-testid="git-worktree-row" data-path={w.path} data-main={w.isMain || undefined} data-idle={w.idle === true || undefined}>
                <Icon name="worktree" className="text-s3-muted" />
                <GitRowText
                  title={
                    <span className="truncate font-mono text-ui-base font-medium" title={w.path}>
                      {worktreeLabel(w.path, main)}
                    </span>
                  }
                  sub={
                    <span className="truncate">
                      {w.isMain ? "Main checkout" : target !== undefined ? target.title : w.origin === "chat" ? "A worktree chat" : w.origin === "card" ? "A card's worktree" : "No card or chat"}
                    </span>
                  }
                />
                <GitCell className="w-52">
                  <Icon name="branch" size="sm" />
                  <span className="truncate font-mono text-ui-xs">{w.branch ?? (w.head === "" ? "detached" : `detached ${w.head.slice(0, 7)}`)}</span>
                </GitCell>
                <GitCell className="w-30">
                  {w.prunable ? (
                    <span className="text-status-warning">Folder missing</span>
                  ) : w.locked ? (
                    <>
                      <Icon name="lock" size="sm" />
                      Locked
                    </>
                  ) : state !== null ? (
                    <span className={state.busy ? "flex items-center gap-1.25 text-text" : undefined}>
                      {state.busy ? <Spinner className="size-icon-sm" /> : null}
                      {state.text}
                    </span>
                  ) : w.idle === true && w.lastUsedAt !== undefined ? (
                    <span data-testid="git-worktree-idle">Idle {idleDays(w.lastUsedAt, now)} days</span>
                  ) : null}
                </GitCell>
                <GitCell className="w-20">{w.dirty === undefined ? null : w.dirty ? <GitLabel>Changes</GitLabel> : "Clean"}</GitCell>
                <GitCell className="w-18 justify-end font-mono tabular-nums" data-testid="git-worktree-size">
                  {size === undefined ? "" : size === null ? "—" : diskSize(size)}
                </GitCell>
                <GitCell className="w-16 justify-end">
                  {open === null ? null : (
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      data-testid="git-worktree-open"
                      disabled={isCurrent}
                      onClick={() => onOpen(open)}
                    >
                      {isCurrent ? "Shown" : "Open"}
                    </Button>
                  )}
                </GitCell>
              </GitRow>
            );
          })}
        </GitList>
      )}
      <ConfirmDialog
        open={pruning !== null}
        title={pruning?.length === 1 ? "Prune 1 idle worktree" : `Prune ${pruning?.length ?? 0} idle worktrees`}
        description={pruneConfirmText(pruning ?? [])}
        confirmLabel="Prune"
        danger
        busy={busy}
        testId="git-worktrees-prune-confirm"
        onConfirm={() => {
          if (pruning === null) return;
          void onPrune(pruning).then(() => setPruning(null));
        }}
        onCancel={() => setPruning(null)}
      >
        <ul className="flex max-h-40 flex-col gap-1 overflow-auto font-mono text-ui-xs text-text-muted">
          {(pruning ?? []).map((p) => (
            <li key={p} className="truncate" title={p}>
              {worktreeLabel(p, main)}
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </div>
  );
}
