import type { DiffSummary } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { pushNoticeToast } from "@/board/toast-store";
import { useProject } from "@/data/store";
import { pickFolderForHost } from "@/remote/host-folder-picker";
import { plural, repoRefusal, useThreadRepos } from "./repos-store";

/*
 * The top of a worktree thread's branch menu (Repos-branches): its branch in each repository, what
 * it changed there, and the way to one more.
 */

/** `add`: one more repository, from the project's or a folder picked now. */
const addRepo = async (threadId: string, projectId: string, repoId: string | null, onAdded: () => void): Promise<void> => {
  let id = repoId;
  if (id === null) {
    const path = await pickFolderForHost();
    if (path === null) return;
    const added = await call((c) => c.AddProjectRepo({ projectId, path }));
    if (!added.ok) return pushNoticeToast(repoRefusal(added.error));
    id = added.value.repos.at(-1)?.id ?? null;
    if (id === null) return;
  }
  const repo = id;
  const r = await call((c) => c.AddThreadRepo({ threadId, repoId: repo }));
  if (r.ok) onAdded();
  else pushNoticeToast(repoRefusal(r.error));
};

export function ThreadReposItems({ threadId, projectId, branch, running, onAdded }: { readonly threadId: string; readonly projectId: string; readonly branch: string; readonly running: boolean; readonly onAdded: () => void }) {
  const repos = useThreadRepos(threadId);
  const project = useProject(projectId);
  const [read, setRead] = useState<Readonly<Record<string, DiffSummary>>>({});
  const ids = repos.map((r) => r.id).join(",");
  useEffect(() => {
    let live = true;
    for (const repo of ids.split(",").filter(Boolean))
      void call((c) => c.GetDiffSummary({ threadId, repo })).then((r) => {
        if (live && r.ok) setRead((had) => ({ ...had, [repo]: r.value }));
      });
    return () => {
      live = false;
    };
  }, [threadId, ids]);
  const left = (project?.repos ?? []).filter((r) => r.id !== projectId && !repos.some((x) => x.id === r.id));
  return (
    <>
      {repos.length === 0 ? null : (
        <div data-testid="thread-repos">
          <DropdownMenuLabel className="font-normal text-text-muted">{`${branch}, in ${repos.length} repos`}</DropdownMenuLabel>
          {repos.map((r) => {
            const now = read[r.id];
            const from = now?.state === "ok" && now.base.kind === "branch-point" ? now.base.baseRef : null;
            return (
              <div key={r.id} data-testid="thread-repo" data-repo={r.name} className="flex min-h-11 items-center gap-3 px-2 py-1">
                <Icon name="folder" size="sm" aria-hidden className="shrink-0 text-text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-base text-text">{r.name}</span>
                  <span className="block truncate font-mono text-ui-sm text-text-muted">{now?.state === "missing" ? "folder missing" : from === null ? "\u00a0" : `from ${from}`}</span>
                </span>
                <span className="shrink-0 text-ui-sm text-text-muted">{now?.state === "ok" ? plural(now.totals.files, "file") : ""}</span>
              </div>
            );
          })}
          <DropdownMenuSeparator />
        </div>
      )}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger data-testid="thread-repo-add" disabled={running}>
          <Icon name="add" size="sm" />
          Add a repo to this thread
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-w-70 min-w-48">
          {left.map((r) => (
            <DropdownMenuItem key={r.id} data-testid="thread-repo-choice" onSelect={() => void addRepo(threadId, projectId, r.id, onAdded)}>
              <Icon name="folder" size="sm" />
              <span className="truncate">{r.name}</span>
            </DropdownMenuItem>
          ))}
          {left.length === 0 ? null : <DropdownMenuSeparator />}
          <DropdownMenuItem data-testid="thread-repo-folder" onSelect={() => void addRepo(threadId, projectId, null, onAdded)}>
            <Icon name="folderAdd" size="sm" />
            Another folder…
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
    </>
  );
}
