import type { DiffFile } from "@aftermath/contracts";
import type { Hue } from "@/components/ui/hue";
import type { IconName } from "@/components/ui/icon";

/*
 * UI 11 (pure), UI v3 (icons, not letters): one look for a file's change in every Git view (Source Control, the side panel's
 * Changes tab, a commit's files). Each change has its letter, the word a screen reader hears, and
 * a hue of the UI 8 palette: green added, amber modified, red deleted, blue renamed, violet
 * copied, pink type changed, orange conflicted, teal untracked. The letter and the word always
 * go with the colour, so it is never the only signal.
 */

export const FILE_CHANGES = ["added", "modified", "deleted", "renamed", "copied", "typeChanged", "conflicted", "untracked"] as const;
export type FileChange = (typeof FILE_CHANGES)[number];

/** UI v3: `icon` is what the badge draws (GitHub Desktop's marks: + added, • modified, − deleted, → renamed). */
export type ChangeLook = { readonly letter: string; readonly icon: IconName; readonly label: string; readonly hue: Hue };

export const CHANGE_LOOK: Readonly<Record<FileChange, ChangeLook>> = {
  added: { letter: "A", icon: "add", label: "Added", hue: "green" },
  modified: { letter: "M", icon: "dot", label: "Modified", hue: "amber" },
  deleted: { letter: "D", icon: "minus", label: "Deleted", hue: "red" },
  renamed: { letter: "R", icon: "arrowRight", label: "Renamed", hue: "blue" },
  copied: { letter: "C", icon: "copy", label: "Copied", hue: "violet" },
  typeChanged: { letter: "T", icon: "edit", label: "Type changed", hue: "pink" },
  conflicted: { letter: "!", icon: "warning", label: "Conflict", hue: "orange" },
  untracked: { letter: "U", icon: "fileAdd", label: "Untracked", hue: "teal" },
};

/** Git's porcelain letter (`M A D R C T`) as a change; anything else reads as modified. */
export const changeOfLetter = (letter: string): FileChange => {
  switch (letter) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "typeChanged";
    case "U":
      return "conflicted";
    default:
      return "modified";
  }
};

/** A diff's file status (the review/Changes diff) as a change. */
export const changeOfDiffStatus = (status: DiffFile["status"]): FileChange => {
  switch (status) {
    case "added":
      return "added";
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    case "type-changed":
      return "typeChanged";
    case "unmerged":
      return "conflicted";
    default:
      return "modified";
  }
};

/** A folder of a file list with the entries directly in it (root is `""`), root first, then by path. */
export type DirGroup<T> = { readonly dir: string; readonly items: ReadonlyArray<T> };

/**
 * Groups a list by the folder of each item's path (`dirOf`), keeping the items' order within a
 * folder. Root files come first, then the folders in path order: a long list reads as a tree one
 * level deep, each folder once with its count.
 */
export const dirGroupsOf = <T>(items: ReadonlyArray<T>, dirOf: (item: T) => string): ReadonlyArray<DirGroup<T>> => {
  const byDir = new Map<string, T[]>();
  for (const item of items) {
    const dir = dirOf(item);
    const list = byDir.get(dir);
    if (list === undefined) byDir.set(dir, [item]);
    else list.push(item);
  }
  return [...byDir.entries()]
    .sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)))
    .map(([dir, list]) => ({ dir, items: list }));
};

/** The folder shown on a group's header line: no trailing slash. */
export const dirLabel = (dir: string): string => (dir.endsWith("/") ? dir.slice(0, -1) : dir);

/** A file icon's family and its hue: code blue, data amber, text teal, images pink, config violet, lock files orange. */
export const FILE_ICON_HUE: Readonly<Partial<Record<IconName, Hue>>> = {
  fileCode: "blue",
  fileData: "amber",
  fileText: "teal",
  fileImage: "pink",
  fileConfig: "violet",
  fileLock: "orange",
};
