import { type EventBody, TURN_CHANGES_MAX_FILES, type TurnChanges } from "@aftermath/contracts";

/* A turn on a thread that works in several repositories. */

/** The thread's worktree in one of the project's other repositories. */
export interface RepoFolder {
  readonly id: string;
  readonly name: string;
  /** The repository's own checkout. */
  readonly root: string;
  /** The worktree. */
  readonly cwd: string;
  readonly active: boolean;
}

/** What the agent is told about them. */
export const reposGuidance = (repos: ReadonlyArray<RepoFolder>): string =>
  [
    "This thread works in more than one repository. Your working directory is one; these are the others, each checked out on this thread's own branch:",
    ...repos.map((r) => `- ${r.name}: ${r.cwd}`),
    "Read and change files there by their full paths, and run a repository's own commands (git, tests, installs) from its folder. Work on the original checkouts of these repositories only if you are asked to.",
  ].join("\n");

/** The changes of a turn in each repository as one, every file with the repository it is in. */
export const changesInRepos = (found: ReadonlyArray<{ readonly repo: string; readonly changes: TurnChanges | null }>): TurnChanges | null => {
  const changed = found.flatMap(({ repo, changes }) => (changes === null ? [] : [{ repo, changes }]));
  if (changed.length === 0) return null;
  const files = changed.flatMap(({ repo, changes }) => changes.files.map((f) => ({ ...f, repo })));
  // At the cap every repository still shows some of its files.
  const share = Math.floor(TURN_CHANGES_MAX_FILES / changed.length);
  const listed = files.length <= TURN_CHANGES_MAX_FILES ? files : changed.flatMap(({ repo }) => files.filter((f) => f.repo === repo).slice(0, share));
  const more = files.length - listed.length + changed.reduce((n, { changes }) => n + (changes.more ?? 0), 0);
  return { type: "turn-changes", files: listed, ...(more > 0 ? { more } : {}), undo: changed.every(({ changes }) => changes.undo) };
};

/** The repositories one turn (its events) changed and has not undone, in order; empty when it worked in one folder. */
export const reposToUndo = (events: ReadonlyArray<EventBody>): ReadonlyArray<string> => {
  const left = new Set<string>();
  for (const e of events) {
    if (e.type === "turn-changes") for (const f of e.files) if (f.repo !== undefined) left.add(f.repo);
    if (e.type === "turn-undone") {
      if (e.repos === undefined) left.clear();
      else for (const id of e.repos) left.delete(id);
    }
  }
  return [...left];
};
