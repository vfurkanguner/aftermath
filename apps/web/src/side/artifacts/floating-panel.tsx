import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** A small panel over a canvas, at its right. */
export function FloatingPanel({ title, testId, place, actions, onClose, children }: { title: string; testId: string; place: "top" | "bottom"; actions?: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <section data-testid={testId} aria-label={title} className={cn("absolute right-3 z-10 flex max-h-3/4 w-68 max-w-9/10 cursor-auto flex-col rounded-xl border border-menu-border bg-menu-bg shadow-menu", place === "top" ? "top-3" : "bottom-16")}>
      <header className="flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3">
        <h2 className="flex-1 truncate text-ui-base font-medium text-text">{title}</h2>
        {actions}
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Close ${title}`} onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto px-3 pt-1 pb-3">{children}</div>
    </section>
  );
}
