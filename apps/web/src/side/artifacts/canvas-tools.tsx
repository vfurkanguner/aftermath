import { Icon, type IconName } from "@/components/ui/icon";

/* The floating tool bar over a canvas (a design's, a whiteboard's). */

export const TOOL_BAR = "absolute inset-x-0 bottom-3 mx-auto flex w-fit max-w-full items-center gap-0.5 rounded-xl border border-menu-border bg-menu-bg p-1 shadow-menu";

export function ToolButton({ label, hint, icon, on, disabled, testId, onClick }: { label: string; /** Its key. */ hint?: string; icon: IconName; on?: boolean; disabled?: boolean; testId: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      {...(on === undefined ? {} : { "aria-pressed": on, "data-state": on ? "on" : "off" })}
      title={hint === undefined ? label : `${label} (${hint})`}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className="flex h-8 w-8 min-w-6 shrink items-center justify-center rounded-lg text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 data-[state=on]:bg-surface-2 data-[state=on]:text-text"
    >
      <Icon name={icon} />
    </button>
  );
}

export const ToolDivider = () => <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />;
