import type { ScmCardTarget, ScmTarget, ScmWorktree } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { GitBar, GitCell, GitLabel, GitList, GitNote, GitRow, GitRowText } from "./git-ui";
import { worktreeLabel } from "./git-view";

/*
 * UI v3 Git page, Worktrees (VSlackGitWorktrees): every git worktree of the project's repository
 * (`ScmWorktreeList`, with each one's dirty state), the main checkout first. A card's worktree
 * names its card and where it stands; Open shows that checkout's changes on this page.
 */

/** Where a card's worktree stands, from its card's column and run. */
const cardState = (t: ScmCardTarget | undefined): { readonly text: string; readonly busy: boolean } | null => {
  if (t === undefined) return null;
  if (t.running) return { text: "Agent working", busy: true };
  const col = t.column.toLowerCase();
  return { text: col === "review" ? "In review" : col === "" ? "" : `${col[0]?.toUpperCase() ?? ""}${col.slice(1)}`, busy: false };
};

export function GitWorktrees({
  worktrees,
  error,
  targets,
  current,
  onOpen,
}: {
  /** null while the first read runs. */
  readonly worktrees: ReadonlyArray<ScmWorktree> | null;
  readonly error: string | null;
  readonly targets: ReadonlyArray<ScmCardTarget>;
  /** The checkout the page shows now (its row's Open is off). */
  readonly current: ScmTarget;
  readonly onOpen: (t: ScmTarget) => void;
}) {
  const main = worktrees?.find((w) => w.isMain)?.path ?? null;
  const list = worktrees === null ? [] : [...worktrees].sort((a, b) => Number(b.isMain) - Number(a.isMain));
  const prunable = list.filter((w) => w.prunable).length;
  return (
    <div data-testid="git-worktrees" className="flex min-h-0 flex-1 flex-col">
      <GitBar>
        <span className="text-ui-sm text-s3-muted">
          {list.length} {list.length === 1 ? "worktree" : "worktrees"}
          {prunable > 0 ? ` · ${prunable} missing on disk` : ""}
        </span>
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
            return (
              <GitRow key={w.path} data-testid="git-worktree-row" data-path={w.path} data-main={w.isMain || undefined}>
                <Icon name="worktree" className="text-s3-muted" />
                <GitRowText
                  title={
                    <span className="truncate font-mono text-ui-base font-medium" title={w.path}>
                      {worktreeLabel(w.path, main)}
                    </span>
                  }
                  sub={
                    <span className="truncate">
                      {w.isMain ? "Main checkout" : target !== undefined ? target.title : w.origin === "chat" ? "A worktree chat" : w.origin === "card" ? "A card's worktree" : "Made outside Aftermath"}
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
                  ) : state === null ? null : (
                    <span className={state.busy ? "flex items-center gap-1.25 text-text" : undefined}>
                      {state.busy ? <Spinner className="size-icon-sm" /> : null}
                      {state.text}
                    </span>
                  )}
                </GitCell>
                <GitCell className="w-20">{w.dirty === undefined ? null : w.dirty ? <GitLabel>Changes</GitLabel> : "Clean"}</GitCell>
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
    </div>
  );
}
