import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** The card of rows a dialog lists repositories in. */
export const REPO_CARD = "flex max-h-80 flex-col divide-y divide-sidebar-line overflow-y-auto rounded-card border border-sidebar-line bg-surface";

/** A repository as the dialogs and the board settings list it: its tile, its name, a quiet line, what can be done. */
export function RepoRow({ name, line, mono = false, missing = false, as: As = "div", testId, children }: { name: string; line: string; mono?: boolean; missing?: boolean; as?: "div" | "label"; testId?: string; children?: ReactNode }) {
  return (
    <As data-testid={testId} data-repo={name} className={cn("flex min-h-14 shrink-0 items-center gap-3 px-3.5 py-2", As === "label" && "cursor-pointer")}>
      <span aria-hidden="true" className="flex size-7.5 shrink-0 items-center justify-center rounded-md bg-s3-fill">
        <Icon name={missing ? "folderMissing" : "folder"} size="sm" className={missing ? "text-warn" : "text-text-muted"} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-base font-medium text-text">{name}</span>
        <span title={line} className={cn("block truncate text-ui-sm text-text-muted", mono && "font-mono text-ui-xs")}>
          {line}
        </span>
      </span>
      {children}
    </As>
  );
}
