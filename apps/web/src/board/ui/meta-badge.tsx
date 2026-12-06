import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { RunLamp, type RunLampState } from "@/components/run-lamp";
import { cn } from "@/lib/utils";

export type MetaTone = "danger" | "warn" | null;

export interface MetaBadgeProps {
  readonly children: ReactNode;
  /** A run lamp before the words (the board's state signature). Wins over `icon`. */
  readonly lamp?: RunLampState;
  readonly icon?: LucideIcon;
  readonly tone?: MetaTone;
  /** The full words on hover (a clamped reason, say). */
  readonly title?: string;
  readonly className?: string;
  readonly "data-testid"?: string;
  readonly "data-state"?: string;
}

const TONE_CLASS: Readonly<Record<NonNullable<MetaTone>, string>> = {
  danger: "text-danger",
  warn: "text-warn",
};

/**
 * Quiet state text: a lamp or an icon, then muted words. No box, no fill (unslop audit item 6);
 * only danger and warn change the tone.
 */
export function MetaBadge({ children, lamp, icon: Icon, tone = null, title, className, ...data }: MetaBadgeProps) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex min-h-5 min-w-0 items-center gap-1.5 text-[12px] leading-snug text-text",
        tone !== null && TONE_CLASS[tone],
        className,
      )}
      {...data}
    >
      {lamp !== undefined && lamp !== "idle" ? (
        <RunLamp state={lamp} aria-hidden="true" className="mx-1" />
      ) : Icon !== undefined ? (
        <Icon className="size-3.5 shrink-0 text-text-muted" aria-hidden="true" />
      ) : null}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
