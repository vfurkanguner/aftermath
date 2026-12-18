import { isBoardIcon } from "@aftermath/contracts";
import { SourceLogo } from "@/components/source-logos";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/**
 * UI v3 P8a: a board's mark (the sidebar's Board card, the boards menu, the settings header): its
 * icon on a quiet tile, or the Aftermath mark when it has none.
 */
export function BoardMark({ icon, className, testId }: { icon: string | undefined; className?: string; testId?: string }) {
  if (!isBoardIcon(icon)) {
    return (
      <span data-testid={testId} data-icon="none" className="inline-flex shrink-0">
        <SourceLogo source="aftermath" className={className} />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      data-testid={testId}
      data-icon={icon}
      className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-s3-fill-2 text-text", className)}
    >
      <Icon name={icon} size="sm" />
    </span>
  );
}
