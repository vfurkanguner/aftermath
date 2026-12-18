import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";

/*
 * UI v3 Git page: a list row's "…" (`.s3-icon.s3-sm` with ph-dots-three) and the menu it opens.
 */

export function GitRowMenu({ label, children, ...props }: { readonly label: string; readonly children: ReactNode; readonly "data-testid"?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="quiet" size="icon-xs" aria-label={label} className="size-6.5 shrink-0 text-s3-muted" {...props}>
          <Icon name="more" size="sm" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Copies `text` (a branch name, a path); a refused clipboard is silent. */
export const copyText = (text: string): void => {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
};
