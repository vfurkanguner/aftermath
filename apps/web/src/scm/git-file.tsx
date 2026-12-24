import type * as React from "react";
import { cn } from "@/lib/utils";
import { CHANGE_LOOK, type FileChange } from "./git-status";

/** How every Git view (the Git page, the Changes tab, a commit's files) marks a file's change. */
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
