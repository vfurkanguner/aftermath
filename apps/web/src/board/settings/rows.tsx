import { createContext, type ReactNode, useContext, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/*
 * The board settings sheet's shared pieces (UI v3 BoardSettingsSheetSlack): a stepper, a switch
 * that stays a native checkbox (the specs `check()` it and find it by role), a group's Save row,
 * and the sheet context each group reports its unsaved edits to.
 */

/** A row's quiet text (a hint under a label, a note). */
export const HINT = "text-ui-sm text-text-muted";
/** A mono field (commands, names). */
export const MONO_FIELD = "h-8 font-mono text-ui-sm md:text-ui-sm";
/** A native select drawn like the sheet's pickers. */
export const NATIVE_SELECT =
  "h-8 rounded-md border border-sidebar-line bg-transparent px-2 text-ui-sm text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50";

const STEP =
  "flex size-6 items-center justify-center rounded-md text-text-muted hover:bg-s3-fill hover:text-text disabled:pointer-events-none disabled:opacity-40";

/**
 * − value + in one quiet pill (the design's `.s3-step`). Testids: `testId`, `testId-dec`,
 * `testId-inc`. `value` null while it loads (both buttons off).
 */
export function Stepper({
  testId,
  value,
  min,
  max,
  unit,
  disabled = false,
  fewer,
  more,
  onChange,
}: {
  readonly testId: string;
  readonly value: number | null;
  readonly min: number;
  readonly max: number;
  readonly unit?: string;
  readonly disabled?: boolean;
  readonly fewer: string;
  readonly more: string;
  readonly onChange: (next: number) => void;
}) {
  return (
    <span role="group" aria-label={`${fewer} / ${more}`} className="flex h-8 shrink-0 items-center gap-1 rounded-md bg-s3-fill px-1">
      <button
        type="button"
        data-testid={`${testId}-dec`}
        aria-label={fewer}
        disabled={value === null || disabled || value <= min}
        onClick={() => value !== null && onChange(value - 1)}
        className={STEP}
      >
        <Icon name="minus" size="sm" aria-hidden="true" />
      </button>
      <span className="flex min-w-6 items-baseline justify-center gap-1">
        <span data-testid={testId} aria-live="polite" className="text-ui-base font-medium text-text tabular-nums">
          {value ?? ""}
        </span>
        {unit === undefined ? null : <span className="text-ui-xs text-text-muted">{unit}</span>}
      </span>
      <button
        type="button"
        data-testid={`${testId}-inc`}
        aria-label={more}
        disabled={value === null || disabled || value >= max}
        onClick={() => value !== null && onChange(value + 1)}
        className={STEP}
      >
        <Icon name="add" size="sm" aria-hidden="true" />
      </button>
    </span>
  );
}

/**
 * An on/off setting drawn as the sheet's switch, but a native checkbox underneath (invisible,
 * over the track), so it keeps the checkbox role, `checked`, and Playwright's `check()`.
 */
export function CheckSwitch({
  checked,
  disabled = false,
  onChange,
  className,
  ...props
}: {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly className?: string;
  readonly id?: string;
  readonly "data-testid"?: string;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
  readonly "aria-describedby"?: string;
}) {
  return (
    <span className={cn("relative inline-flex h-6 w-10 shrink-0", className)}>
      <input
        type="checkbox"
        {...props}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none h-6 w-10 rounded-full bg-switch-off transition-colors peer-checked:bg-text peer-disabled:opacity-50 peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-0.5 left-0.5 size-5 rounded-full bg-knob shadow-knob transition-transform peer-checked:translate-x-4 peer-checked:bg-bg peer-disabled:opacity-50"
      />
    </span>
  );
}

/** A group's foot: its message (an error or a note), then Cancel-free Save on the right. */
export function SaveRow({
  error,
  testId,
  disabled,
  onSave,
  label = "Save",
  children,
}: {
  readonly error: string | null;
  readonly testId: string;
  readonly disabled: boolean;
  readonly onSave: () => void;
  readonly label?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        {error === null ? null : (
          <p role="alert" className="text-ui-sm text-danger">
            {error}
          </p>
        )}
      </div>
      {children}
      <Button type="button" size="sm" data-testid={testId} disabled={disabled} onClick={onSave}>
        {label}
      </Button>
    </div>
  );
}

/** A label-left / control-right row with free content on the right (several controls, a value). */
export function Row({
  label,
  hint,
  children,
  className,
  labelId,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly labelId?: string;
}) {
  return (
    <div data-slot="setting-row" className={cn("flex min-h-12 items-center justify-between gap-3 px-3.5 py-2.5", className)}>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span id={labelId} className="text-ui-base text-text">
          {label}
        </span>
        {hint === undefined ? null : <span className={HINT}>{hint}</span>}
      </div>
      {children === undefined ? null : <div className="flex min-w-0 shrink-0 items-center justify-end gap-2">{children}</div>}
    </div>
  );
}

/** A row that holds a block (a textarea, a list): its label above, the content under it. */
export function BlockRow({
  label,
  hint,
  aside,
  htmlFor,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly aside?: ReactNode;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={htmlFor} className="text-ui-base text-text">
          {label}
        </label>
        {aside}
      </div>
      {children}
      {hint === undefined ? null : <span className={HINT}>{hint}</span>}
    </div>
  );
}

/** What the sheet offers its groups: report unsaved edits, and say a save went through. */
export interface SettingsSheetApi {
  readonly projectId: string;
  /** A group has (or no longer has) unsaved edits. */
  readonly setDirty: (group: string, dirty: boolean) => void;
  /**
   * A group saved and is done: the sheet closes, unless another group still holds unsaved edits
   * (those are never dropped by someone else's Save).
   */
  readonly saved: (group: string) => void;
  /** Close the sheet (a row that hands over to another dialog). */
  readonly close: () => void;
}

export const SettingsSheetContext = createContext<SettingsSheetApi | null>(null);

export const useSettingsSheet = (): SettingsSheetApi => {
  const api = useContext(SettingsSheetContext);
  if (api === null) throw new Error("useSettingsSheet outside the board settings sheet");
  return api;
};

/** Reports `dirty` for `group` while it is mounted (and clean once it unmounts). */
export const useDirty = (group: string, dirty: boolean): void => {
  const { setDirty } = useSettingsSheet();
  useEffect(() => {
    setDirty(group, dirty);
  }, [group, dirty, setDirty]);
  useEffect(() => () => setDirty(group, false), [group, setDirty]);
};
