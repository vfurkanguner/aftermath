import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { IconName } from "@/components/ui/icon-names";
import { SwapIcon } from "@/components/ui/swap-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { splitPath } from "./scm-view";

/*
 * The 40 px line over a file on the Git page (a change, a commit's file, a conflict): its path with
 * the folder quiet, what changed in it, and its quiet icon buttons.
 */

/** A path as the page writes it: the folder quiet, the name in the text colour. */
export function PathText({ path, className }: { readonly path: string; readonly className?: string }) {
  const { dir, name } = splitPath(path);
  return (
    <span title={path} className={cn("min-w-0 truncate", className)}>
      {dir === "" ? null : <span className="text-s3-muted">{dir}</span>}
      {name}
    </span>
  );
}

/** "+2 −2", green and red; a side with nothing is left out. */
export function Counts({ additions, deletions, className }: { readonly additions: number | null; readonly deletions: number | null; readonly className?: string }) {
  if ((additions ?? 0) === 0 && (deletions ?? 0) === 0) return null;
  return (
    <span className={cn("flex shrink-0 gap-2 font-mono text-ui-xs tabular-nums", className)}>
      {(additions ?? 0) > 0 ? <span className="text-status-success">+{additions}</span> : null}
      {(deletions ?? 0) > 0 ? <span className="text-status-danger">−{deletions}</span> : null}
    </span>
  );
}

export function FileHead({ path, note, children }: { readonly path: string; readonly note?: ReactNode; readonly children?: ReactNode }) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-sidebar-line pr-2.5 pl-4 text-ui-base text-text">
      <PathText path={path} />
      {note}
      <span className="flex-1" />
      <span className="flex shrink-0 items-center gap-1">{children}</span>
    </div>
  );
}

/** A quiet 28 px icon button with its name in a tooltip. */
export function HeadButton({ icon, label, className, ...props }: { readonly icon: IconName; readonly label: string } & Omit<ComponentProps<typeof Button>, "children">) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="quiet" size="icon-compact" aria-label={label} className={cn("size-7 aria-pressed:bg-s3-fill aria-pressed:text-text", className)} {...props}>
          <SwapIcon name={icon} size="sm" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Opens a file of the project's checkout in its default app. */
export const openProjectFile = async (projectId: string, path: string): Promise<boolean> =>
  (await call((c) => c.EditorOpenPath({ projectId, threadId: null, path, how: "open" }))).ok;
