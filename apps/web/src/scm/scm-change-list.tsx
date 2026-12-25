import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ChangeLetter } from "./git-file";
import { GitRowMenu } from "./git-row-menu";
import { type ScmFileRow, splitPath } from "./scm-view";

/*
 * Changes: the changed files as one flat list. A row is the file's box (ticked: it goes into the
 * commit; a dash: part of it does), its path with the folder quiet, and its change as a coloured
 * letter. The head line ticks every file at once; its "…" (`menu`, the page's own items after the
 * bulk ones) holds everything else. Discard shows on a row's hover.
 */

type Selected = { readonly path: string; readonly side: "staged" | "unstaged" };

/** The design's 16 px visual box inside a 24 px hit target (WCAG 2.5.8). */
export function PickBox({
  state,
  label,
  disabled,
  onToggle,
  ...props
}: {
  readonly state: "all" | "some" | "none";
  readonly label: string;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly "data-testid"?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "all" ? true : state === "some" ? "mixed" : false}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="relative z-10 -mx-1 inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-offset-1 disabled:opacity-50"
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-4 items-center justify-center rounded-check",
          state === "none" ? "shadow-check" : "bg-text text-bg",
        )}
      >
        {state === "none" ? null : <Icon name={state === "all" ? "check" : "minus"} size="sm" className="size-3" />}
      </span>
    </button>
  );
}

export function ScmChangeList({
  rows,
  readOnly,
  selected,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
  menu,
}: {
  /** The page's items at the end of the "…". */
  readonly menu?: ReactNode;
  readonly rows: ReadonlyArray<ScmFileRow>;
  readonly readOnly: boolean;
  readonly selected: Selected | null;
  readonly onSelect: (row: ScmFileRow) => void;
  readonly onStage: (paths: ReadonlyArray<string>) => void;
  readonly onUnstage: (paths: ReadonlyArray<string>) => void;
  readonly onDiscard: (paths: ReadonlyArray<string>) => void;
}) {
  const files = rows.filter((r) => r.change !== "conflicted");
  const picked = files.filter((r) => r.staged !== "none").length;
  const all = files.length > 0 && files.every((r) => r.staged === "all") ? "all" : picked > 0 ? "some" : "none";
  const discardable = files.filter((r) => r.groups.includes("changes") || r.groups.includes("untracked")).map((r) => r.entry.path);
  const paths = (r: ScmFileRow) => (r.entry.origPath === undefined ? [r.entry.path] : [r.entry.path, r.entry.origPath]);
  const plural = rows.length === 1 ? "file" : "files";
  return (
    <div data-testid="scm-changes" className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2.5 border-b border-sidebar-line pr-1.5 pl-3.5 text-ui-sm text-s3-muted">
        <PickBox
          data-testid="scm-stage-all"
          state={all}
          label={all === "all" ? "Leave every file out of the commit" : "Put every file in the commit"}
          disabled={readOnly || files.length === 0}
          onToggle={() => (all === "all" ? onUnstage(files.flatMap(paths)) : onStage(files.filter((r) => r.staged !== "all").flatMap(paths)))}
        />
        <h2 className="min-w-0 flex-1 truncate">{rows.length === 0 ? "No changed files" : `${rows.length} changed ${plural}`}</h2>
        <span data-testid="scm-picked" className="sr-only">
          {picked} selected
        </span>
        <GitRowMenu label="Discard all, undo and more" data-testid="scm-changes-menu">
          <DropdownMenuItem data-testid="scm-stage-every" disabled={readOnly || all === "all"} onSelect={() => onStage(files.flatMap(paths))}>
            <Icon name="add" size="sm" />
            Pick every file
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="scm-unstage-every" disabled={readOnly || picked === 0} onSelect={() => onUnstage(files.filter((r) => r.staged !== "none").flatMap(paths))}>
            <Icon name="minus" size="sm" />
            Pick none
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem data-testid="scm-discard-all" variant="destructive" disabled={readOnly || discardable.length === 0} onSelect={() => onDiscard(discardable)}>
            <Icon name="discard" size="sm" />
            Discard every change
          </DropdownMenuItem>
          {menu}
        </GitRowMenu>
      </div>
      <ul aria-label="Changed files" className="flex min-h-0 flex-1 flex-col overflow-auto">
        {rows.map((row) => {
          const path = row.entry.path;
          const isSelected = selected?.path === path;
          const { dir, name } = splitPath(path);
          const conflict = row.change === "conflicted";
          const canDiscard = row.groups.includes("changes") || row.groups.includes("untracked");
          return (
            <li
              key={path}
              data-testid="scm-row"
              data-path={path}
              data-group={row.groups.join(" ")}
              data-staged={row.staged}
              data-change={row.change}
              data-selected={isSelected || undefined}
              className={cn(
                "group/row relative flex h-8 shrink-0 items-center gap-2.5 px-3.5 hover:bg-s3-fill",
                isSelected && "bg-s3-fill",
              )}
            >
              <PickBox
                data-testid="scm-row-stage"
                state={row.staged}
                label={row.staged === "all" ? `Unstage ${path}` : conflict ? `Resolve ${path}` : `Stage ${path}`}
                disabled={readOnly}
                // A conflicted file is never staged blind (its markers would be committed): the box opens its merge.
                onToggle={() => (conflict ? onSelect(row) : row.staged === "all" ? onUnstage(paths(row)) : onStage(paths(row)))}
              />
              <button
                type="button"
                data-testid="scm-row-open"
                aria-current={isSelected || undefined}
                title={row.entry.origPath === undefined ? path : `${row.entry.origPath} → ${path}`}
                onClick={() => onSelect(row)}
                className="flex min-h-6 min-w-0 flex-1 items-center truncate text-left text-ui-base outline-offset-2 after:absolute after:inset-0"
              >
                <span className="min-w-0 truncate">
                  {dir === "" ? null : <span className="text-s3-muted">{dir}</span>}
                  {name}
                </span>
              </button>
              {canDiscard ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="quiet"
                      size="icon-xs"
                      data-testid="scm-row-discard"
                      aria-label={`Discard changes to ${path}`}
                      disabled={readOnly}
                      onClick={() => onDiscard(paths(row))}
                      className="relative z-10 size-6 text-s3-muted opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                    >
                      <Icon name="discard" size="sm" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Discard changes</TooltipContent>
                </Tooltip>
              ) : null}
              <ChangeLetter data-testid="scm-row-status" change={row.change} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
