import type { ProjectGitStatus } from "@aftermath/contracts";

/*
 * UI 2 (pure): the sidebar's compact git line under a project row: the branch, ↑ahead ↓behind
 * (only when non-zero) and a dirty dot. Nothing for a folder that is not a git checkout.
 */

export interface SidebarGitView {
  /** The branch, or `detached 1a2b3c4`. */
  readonly branch: string;
  readonly ahead: number;
  readonly behind: number;
  /** Changed files in the checkout (0: clean). */
  readonly dirty: number;
  /** The whole line in words, for the button's name and tooltip. */
  readonly label: string;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export const sidebarGitView = (s: ProjectGitStatus | null): SidebarGitView | null => {
  if (s === null) return null;
  let branch: string;
  let ahead = 0;
  let behind = 0;
  let dirty: number;
  switch (s.state) {
    case "no-git":
    case "unsafe-repo":
      return null;
    case "unborn":
      branch = s.branch;
      dirty = s.dirty;
      break;
    case "detached":
      branch = `detached ${s.sha.slice(0, 7)}`;
      dirty = s.dirty;
      break;
    case "branch":
      branch = s.branch;
      ahead = s.ahead;
      behind = s.behind;
      dirty = s.dirty;
      break;
  }
  const parts = [branch];
  if (ahead > 0) parts.push(`${ahead} ahead`);
  if (behind > 0) parts.push(`${behind} behind`);
  parts.push(dirty === 0 ? "clean" : plural(dirty, "changed file", "changed files"));
  return { branch, ahead, behind, dirty, label: parts.join(", ") };
};

/** A branch every project sits on by default: its name beside each project says nothing. */
export const isDefaultBranch = (branch: string): boolean => branch === "main" || branch === "master";

/** The project has a git checkout the Source Control panel can open (the context menu's item). */
export const hasScm = (s: ProjectGitStatus | null): boolean => s !== null && s.state !== "no-git";
