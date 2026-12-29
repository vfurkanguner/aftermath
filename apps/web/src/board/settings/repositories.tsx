import { type ProjectRepoDetails, PROJECT_REPOS_MAX } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Section } from "@/components/ui/section";
import { call } from "@/data/connection";
import { useProject } from "@/data/store";
import { pickFolderForHost } from "@/remote/host-folder-picker";
import { RepoRow } from "@/repos/repo-row";
import { useProjectRepos } from "@/repos/repos-store";
import { homePath } from "@/scm/git-view";
import { ConfirmDialog } from "../confirm-dialog";
import { CheckSwitch, FieldError, Row } from "./rows";

/* The project's repositories, and how the pull requests of a thread that changed several merge (Repos-settings). */

export function RepositoriesPane({ projectId, shown }: { readonly projectId: string; readonly shown: boolean }) {
  const project = useProject(projectId);
  const { value, change } = useProjectRepos(projectId, shown);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ProjectRepoDetails | null>(null);
  const run = async (work: Parameters<typeof change>[0]): Promise<void> => {
    setBusy(true);
    setError(await change(work));
    setBusy(false);
  };
  const add = async (): Promise<void> => {
    const path = await pickFolderForHost();
    if (path !== null) await run(() => call((c) => c.AddProjectRepo({ projectId, path })));
  };
  const find = async (repoId: string): Promise<void> => {
    const path = await pickFolderForHost();
    if (path !== null) await run(() => call((c) => c.MoveProjectRepo({ projectId, repoId, path })));
  };
  const repos = value?.repos ?? [];
  const first = repos.find((r) => r.id === value?.mergeFirst);
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-2">
        <Section
          title="Repositories"
          description={repos.length > 1 ? "A thread can change all of these." : "Add one more and a thread can change both."}
          actions={
            <Button type="button" variant="outline" size="sm" data-testid="repos-add" disabled={busy || value === null || repos.length >= PROJECT_REPOS_MAX} onClick={() => void add()}>
              <Icon name="add" size="sm" />
              Add
            </Button>
          }
        >
          {repos.map((r) => (
            <RepoRow key={r.id} testId="repos-row" name={r.name} missing={r.missing} mono={!r.missing} line={r.missing ? `Not at ${homePath(r.path)} any more` : homePath(r.path)}>
              {r.missing ? (
                <>
                  {r.id === projectId ? null : (
                    <Button type="button" variant="quiet" size="sm" data-testid="repos-remove" disabled={busy} onClick={() => setRemoving(r)}>
                      Remove
                    </Button>
                  )}
                  <Button type="button" variant="chip" size="sm" data-testid="repos-find" disabled={busy} onClick={() => void find(r.id)}>
                    Find folder
                  </Button>
                </>
              ) : (
                <>
                  {r.branch === null ? null : (
                    <span className="flex min-w-0 shrink items-center gap-1.5 text-text-muted">
                      <Icon name="branch" size="sm" aria-hidden />
                      <span className="max-w-40 truncate font-mono text-ui-sm">{r.branch}</span>
                    </span>
                  )}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button type="button" variant="quiet" size="icon-xs" data-testid="repos-more" aria-label={`More for ${r.name}`} disabled={busy}>
                        <Icon name="more" size="sm" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => void find(r.id)}>
                        <Icon name="folderOpen" size="sm" />
                        Use another folder…
                      </DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" data-testid="repos-remove" disabled={r.id === projectId} title={r.id === projectId ? "The project's own folder stays" : undefined} onSelect={() => setRemoving(r)}>
                        <Icon name="delete" size="sm" />
                        Remove
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              )}
            </RepoRow>
          ))}
        </Section>
        <FieldError error={error} testId="repos-error" />
      </div>
      {value === null || repos.length < 2 ? null : (
        <Section title="Pull requests">
          <Row label="Merge together" hint="Nothing merges until every pull request passes">
            <CheckSwitch data-testid="repos-together" aria-label="Merge together" checked={value.mergeTogether} disabled={busy} onChange={(together) => void run(() => call((c) => c.SetRepoMerging({ projectId, together })))} />
          </Row>
          <Row label="Merge first">
            <Combobox
              aria-label="Merge first"
              options={repos.map((r) => ({ value: r.id, label: r.name, testId: "repos-first-option" }))}
              value={value.mergeFirst}
              disabled={busy}
              onValueChange={(id) => void run(() => call((c) => c.SetRepoMerging({ projectId, first: id })))}
              trigger={
                <Button type="button" variant="ghost" size="sm" data-testid="repos-first" className="gap-1.5 font-normal">
                  {first?.name ?? ""}
                  <Icon name="chevronUpDown" size="sm" className="text-text-muted" />
                </Button>
              }
            />
          </Row>
        </Section>
      )}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? ""} from ${project?.name ?? ""}?`}
        description="The folder stays on your Mac. Threads that changed it keep their history."
        confirmLabel="Remove"
        danger
        busy={busy}
        testId="repos-remove-confirm"
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          const repo = removing;
          setRemoving(null);
          if (repo !== null) void run(() => call((c) => c.RemoveProjectRepo({ projectId, repoId: repo.id })));
        }}
      />
    </div>
  );
}
