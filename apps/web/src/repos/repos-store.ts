import type { ProjectRepos } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { type CallResult, call } from "@/data/connection";
import { useProject, useWorkspaceSelector } from "@/data/store";

/*
 * A project's repositories: the workspace knows which ones it has; the branch each folder is on, a
 * folder that is gone and how pull requests merge are read here.
 */

export type Refused = { readonly refused: string };

const WHY: Readonly<Record<string, string>> = {
  registered: "That folder is in the project already.",
  "too-many": "A project holds up to 12 repos.",
  main: "The project's own folder stays.",
  general: "This project holds no repos.",
  "no-worktree": "This thread works in the project's own folder, so it cannot take another repo.",
};

/** Why a change to the repositories was refused, in the owner's words. */
export const repoRefusal = (error: unknown): string => {
  const { _tag, reason, detail } = (typeof error === "object" && error !== null ? error : {}) as { _tag?: string; reason?: string; detail?: string };
  if (_tag === "NotGitRepo") return "That folder is not a Git repo.";
  if (_tag === "RepoRefused") return WHY[reason ?? ""] ?? "That did not work.";
  if (_tag === "WorktreeError") return detail === undefined || detail === "" ? "The branch could not be made there." : detail;
  return "That did not work. Try again.";
};

export interface ProjectReposState {
  /** Null until read. */
  readonly value: ProjectRepos | null;
  /** Runs a change and shows what it left; why it was refused, or null. */
  readonly change: (run: () => Promise<CallResult<ProjectRepos, unknown>>) => Promise<string | null>;
}

/** Read while `on`, again when the project's repositories change and when the window is shown. */
export function useProjectRepos(projectId: string | null, on = true): ProjectReposState {
  const [value, setValue] = useState<ProjectRepos | null>(null);
  const project = useProject(projectId);
  const listed = JSON.stringify(project?.repos ?? project?.path ?? null);
  const readable = on && projectId !== null && project !== undefined;
  useEffect(() => {
    if (!readable) return;
    let live = true;
    const read = () =>
      void call((c) => c.ReadProjectRepos({ projectId })).then((r) => {
        if (live) setValue(r.ok ? r.value : null);
      });
    read();
    window.addEventListener("focus", read);
    return () => {
      live = false;
      window.removeEventListener("focus", read);
    };
  }, [projectId, readable, listed]);
  const change = useCallback(async (run: () => Promise<CallResult<ProjectRepos, unknown>>): Promise<string | null> => {
    const r = await run();
    if (!r.ok) return repoRefusal(r.error);
    setValue(r.value);
    return null;
  }, []);
  return { value: readable ? value : null, change };
}

const NONE: ReadonlyArray<{ readonly id: string; readonly name: string }> = [];

/** The repositories a thread may change, when it is more than one; else none. */
export const useThreadRepos = (threadId: string | null): ReadonlyArray<{ readonly id: string; readonly name: string }> =>
  useWorkspaceSelector(useCallback((w) => (threadId === null ? undefined : w?.projects.flatMap((p) => p.threads).find((t) => t.id === threadId)?.repos) ?? NONE, [threadId]));

export const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
