import { PROJECT_REPOS_MAX } from "@aftermath/contracts";
import { useState } from "react";
import { CheckBox, FieldError } from "@/board/settings/rows";
import { Button } from "@/components/ui/button";
import { Dialog, dialogAction, DialogContent, DialogDescription, DialogFooter, DialogHeader, dialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { pickFolderForHost } from "@/remote/host-folder-picker";
import { homePath } from "@/scm/git-view";
import { answerNewProject, lastChange, type NewProjectAsk, pickedAtFirst } from "./new-project-store";
import { REPO_CARD, RepoRow } from "./repo-row";
import { repoRefusal } from "./repos-store";

/* A new project of several repositories (Repos-found and Idea-repos-project). */

const nameOf = (path: string): string => path.split("/").filter(Boolean).at(-1) ?? path;
const same = (a: string) => (b: string) => a !== b;

export default function NewProjectDialog({ ask }: { readonly ask: NewProjectAsk }) {
  const [now] = useState(() => Date.now());
  const [found, setFound] = useState(ask.kind === "found" ? ask : null);
  const [paths, setPaths] = useState<ReadonlyArray<string>>(ask.kind === "found" ? pickedAtFirst(ask.repos, now, PROJECT_REPOS_MAX) : []);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const full = paths.length >= PROJECT_REPOS_MAX;

  const change = async (): Promise<void> => {
    const path = await pickFolderForHost();
    if (path === null) return;
    const r = await call((c) => c.FindReposIn({ path }));
    if (!r.ok) return setError(repoRefusal(r.error));
    setError(null);
    setFound({ kind: "found", ...r.value });
    setPaths(pickedAtFirst(r.value.repos, now, PROJECT_REPOS_MAX));
  };
  const add = async (): Promise<void> => {
    const path = await pickFolderForHost();
    if (path === null) return;
    const r = await call((c) => c.FindReposIn({ path }));
    if (!r.ok) return setError(repoRefusal(r.error));
    setError(null);
    const news = pickedAtFirst(r.value.repos, now, PROJECT_REPOS_MAX);
    setPaths((had) => [...new Set([...had, ...news])].slice(0, PROJECT_REPOS_MAX));
    setName((had) => (had === "" ? nameOf(r.value.path) : had));
  };
  const create = async (): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.CreateRepoProject({ name: found === null ? name : nameOf(found.path), paths }));
    setBusy(false);
    if (r.ok) answerNewProject(r.value.id);
    else setError(repoRefusal(r.error));
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : answerNewProject(null))}>
      <DialogContent data-testid="new-project" data-kind={ask.kind} showCloseButton={false} className={cn(dialogPanel, "max-w-115 sm:max-w-115")}>
        <DialogHeader className="gap-1.25 text-left">
          <DialogTitle className="text-ui-title font-semibold">{found === null ? "New project" : `${found.repos.length} ${found.repos.length === 1 ? "repo" : "repos"} in this folder`}</DialogTitle>
          <DialogDescription className="text-ui-row">{found === null ? "A thread can change every folder in it." : "Pick the ones that belong together. A thread can change all of them."}</DialogDescription>
        </DialogHeader>
        {found === null ? (
          <>
            <Input autoFocus aria-label="Project name" data-testid="new-project-name" placeholder="Project name" value={name} onChange={(e) => setName(e.target.value)} className="mt-4 h-9" />
            <div className={cn(REPO_CARD, "mt-3")}>
              {paths.map((path) => (
                <RepoRow key={path} testId="new-project-repo" name={nameOf(path)} line={homePath(path)} mono>
                  <Button type="button" variant="quiet" size="icon-xs" aria-label={`Leave ${nameOf(path)} out`} onClick={() => setPaths(paths.filter(same(path)))}>
                    <Icon name="close" size="sm" />
                  </Button>
                </RepoRow>
              ))}
              {full ? null : (
                <button type="button" data-testid="new-project-add" onClick={() => void add()} className="flex min-h-11 shrink-0 items-center gap-3 px-3.5 text-left text-ui-base text-text-muted outline-none hover:text-text focus-visible:bg-s3-fill">
                  <span aria-hidden="true" className="flex w-7.5 justify-center">
                    <Icon name="add" size="sm" />
                  </span>
                  Add a folder
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="mt-4 flex h-9 shrink-0 items-center gap-2.5 rounded-md border border-sidebar-line pr-1 pl-3">
              <Icon name="folderOpen" size="sm" aria-hidden className="shrink-0 text-text-muted" />
              <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text">{homePath(found.path)}</span>
              <Button type="button" variant="quiet" size="sm" data-testid="new-project-change" className="h-7" onClick={() => void change()}>
                Change
              </Button>
            </div>
            <div className={cn(REPO_CARD, "mt-3")}>
              {found.repos.map((r) => {
                const old = lastChange(r.changedAt, now);
                const on = paths.includes(r.path);
                return (
                  <RepoRow key={r.path} as="label" testId="new-project-repo" name={r.name} line={old ?? homePath(r.path)} mono={old === null}>
                    {/* The first one picked is the project's own folder. */}
                    <CheckBox aria-label={r.name} checked={on} disabled={!on && full} onChange={() => setPaths(on ? paths.filter(same(r.path)) : found.repos.filter((x) => x.path === r.path || paths.includes(x.path)).map((x) => x.path))} />
                  </RepoRow>
                );
              })}
            </div>
          </>
        )}
        <div className="mt-2 empty:hidden">
          <FieldError error={error} testId="new-project-error" />
        </div>
        <DialogFooter className="mt-5.5">
          <Button type="button" variant="ghost" className={cn(dialogAction, "text-text-muted")} onClick={() => answerNewProject(null)}>
            Cancel
          </Button>
          <Button type="button" variant="primary" className={dialogAction} data-testid="new-project-create" disabled={busy || paths.length === 0 || (found === null && name.trim() === "")} onClick={() => void create()}>
            Create project
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
