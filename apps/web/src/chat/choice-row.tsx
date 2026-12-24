import type { ComponentProps, ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** The mark of a choice: a filled ring for a picked one, a tick when several may be picked. */
export function ChoiceMark({ on, many = false }: { on: boolean; many?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-4 shrink-0 items-center justify-center border transition-colors duration-(--motion-fast)",
        many ? "rounded-sm" : "rounded-full",
        on ? "border-primary-lit bg-primary-lit text-primary-lit-foreground" : "border-control-ring bg-transparent",
      )}
    >
      {on ? many ? <Icon name="check" size="auto" className="size-3" /> : <span className="size-1.5 rounded-full bg-current" /> : null}
    </span>
  );
}

/** One choice of a few, as a row: its mark, its name and what it means. */
export function ChoiceRow({ on, many = false, title, detail, className, ...props }: { on: boolean; many?: boolean; title: ReactNode; detail?: ReactNode } & Omit<ComponentProps<"button">, "title" | "children">) {
  return (
    <button
      type="button"
      role={many ? "checkbox" : "radio"}
      aria-checked={on}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 rounded-card px-3 py-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring",
        on ? "bg-s3-fill-2" : "hover:bg-s3-fill",
        className,
      )}
      {...props}
    >
      <ChoiceMark on={on} many={many} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-ui-md font-medium text-text">{title}</span>
        {detail === undefined || detail === "" || detail === null ? null : <span className="text-ui-base break-words text-text-muted">{detail}</span>}
      </span>
    </button>
  );
}
