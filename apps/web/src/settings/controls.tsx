import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A section card of the Settings panel. */
export function Section({
  testId,
  title,
  note,
  children,
}: {
  readonly testId: string;
  readonly title: string;
  readonly note?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <section data-testid={testId} aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-[13px] font-medium text-text">{title}</h3>
        {note === undefined ? null : <p className="text-xs text-text-muted">{note}</p>}
      </div>
      <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface">
        {children}
      </div>
    </section>
  );
}

/** One labelled row inside a section: the label (and hint) on the left, the control on the right. */
export function Row({
  label,
  hint,
  children,
}: {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-2.5">
      <div className="flex min-w-0 flex-col">
        <span className="text-[13px] text-text">{label}</span>
        {hint === undefined ? null : <span className="text-xs text-text-muted">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/** An on/off switch: a button with `role="switch"`, drawn dark like the rest of the app. */
export function Switch({
  testId,
  label,
  checked,
  onChange,
  disabled,
}: {
  readonly testId: string;
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      data-checked={checked ? "true" : "false"}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative h-6 w-10 shrink-0 rounded-full border border-border transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50",
        checked ? "bg-text" : "bg-surface-2",
      )}
    >
      <span
        className={cn(
          "absolute top-[3px] left-[3px] size-4 rounded-full transition-transform",
          checked ? "translate-x-4 bg-bg" : "translate-x-0 bg-text-muted",
        )}
      />
    </button>
  );
}

/** The small secondary button every settings action uses. */
export function ActionButton({
  testId,
  onClick,
  disabled,
  danger,
  children,
}: {
  readonly testId?: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "h-7 shrink-0 rounded-md bg-surface-2 px-2.5 text-xs outline-none hover:bg-border focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
        danger ? "text-danger" : "text-text",
      )}
    >
      {children}
    </button>
  );
}
