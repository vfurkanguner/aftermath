import type * as React from "react";
import { Badge } from "@/components/ui/badge";
import { HUE_TEXT } from "@/components/ui/hue";
import { Icon, type IconSize } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { fileIconOf } from "./file-icon";
import { CHANGE_LOOK, dirLabel, FILE_ICON_HUE, type FileChange } from "./git-status";
import { splitPath } from "./scm-view";

/*
 * UI 11: the pieces every Git view draws a file with, so Source Control, the Changes tab and a
 * commit's files look the same: the file type's icon in its family's hue, the change as a tinted
 * letter badge, the name bold with its folder dimmed, and a folder's header line with its count.
 */

/** The file type's icon, in its family's hue (a plain file stays muted). */
export function FileIcon({ path, size = "md", className }: { readonly path: string; readonly size?: IconSize; readonly className?: string }) {
  const name = fileIconOf(path);
  const hue = FILE_ICON_HUE[name];
  return <Icon name={name} size={size} data-file-icon={name} className={cn(hue === undefined ? "text-text-muted" : HUE_TEXT[hue], className)} />;
}

/** The change as its mark (UI v3: an icon, not a letter) on its hue's tint, read out as its word ("Added"). */
export function ChangeBadge({ change, className, ...props }: Omit<React.ComponentProps<"span">, "children"> & { readonly change: FileChange }) {
  const look = CHANGE_LOOK[change];
  return (
    <Badge
      hue={look.hue}
      data-change={change}
      // A named image: a bare span may not carry aria-label (axe aria-prohibited-attr).
      role="img"
      aria-label={look.label}
      title={look.label}
      className={cn("h-5 w-5 px-0", className)}
      {...props}
    >
      <Icon name={look.icon} size="sm" weight={look.icon === "dot" ? "fill" : "regular"} className={look.icon === "dot" ? "size-2" : undefined} />
    </Badge>
  );
}

/**
 * A file's path: the name in weight, the folder dimmed after it (`showDir`: off under a folder
 * header, which already names it). A rename shows where it came from.
 */
export function FilePath({ path, from, showDir = true }: { readonly path: string; readonly from?: string; readonly showDir?: boolean }) {
  const { dir, name } = splitPath(path);
  return (
    <span title={from === undefined ? path : `${from} → ${path}`}>
      {from === undefined ? null : <span className="text-text-muted">{`${from} → `}</span>}
      <span className="font-medium">{name}</span>
      {showDir && dir !== "" ? <span className="pl-1.5 text-ui-sm text-text-muted">{dir}</span> : null}
    </span>
  );
}

/** A folder's header line in a file list: its icon, its path and how many files of the list are in it. */
export function DirHeader({ dir, count, className }: { readonly dir: string; readonly count: number; readonly className?: string }) {
  return (
    <li
      data-testid="git-dir"
      data-dir={dirLabel(dir)}
      className={cn("flex h-7 min-w-0 items-center gap-2 px-3 text-ui-sm text-text-muted", className)}
    >
      <Icon name="folder" size="sm" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-mono" title={dir}>
        {dirLabel(dir)}
      </span>
      <Badge variant="secondary" data-testid="git-dir-count" aria-label={`${count} ${count === 1 ? "file" : "files"}`} className="h-5 px-1.5 tabular-nums">
        {count}
      </Badge>
    </li>
  );
}

const LETTER_HUE: Readonly<Partial<Record<FileChange, string>>> = {
  added: "text-status-success",
  untracked: "text-status-success",
  deleted: "text-status-danger",
  modified: "text-status-warning",
  conflicted: "text-status-danger",
};

/** A file's change as one letter in its colour (M, A, D, R…), its word for screen readers. */
export function ChangeLetter({ change, className, ...props }: Omit<React.ComponentProps<"span">, "children"> & { readonly change: FileChange }) {
  const look = CHANGE_LOOK[change];
  // A new untracked file reads "A": it is added once its box is ticked.
  const letter = change === "untracked" ? "A" : look.letter;
  return (
    <span
      data-testid="scm-change-letter"
      data-change={change}
      title={look.label}
      className={cn("shrink-0 text-ui-sm font-semibold", LETTER_HUE[change] ?? "text-s3-muted", className)}
      {...props}
    >
      <span aria-hidden="true">{letter}</span>
      <span className="sr-only">{look.label}</span>
    </span>
  );
}
