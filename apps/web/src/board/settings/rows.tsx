import { type ComponentProps, createContext, type KeyboardEvent, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/*
 * The board settings sheet's shared pieces (UI v3 BoardSettingsSheetSlack): rows, a stepper, a
 * switch that stays a native checkbox (the specs `check()` it and find it by role), the "More" row
 * that folds the rarely used options away, and the one save model: a switch, stepper, select or
 * pick saves at once; a text field saves when it loses focus or on Enter (a box, on blur or
 * Cmd+Enter), and a value it refuses shows its reason under the row. Each group shows a small
 * "Saved" after a save. Only the column and rule pages keep an explicit Save.
 */

/** A row's quiet text (a hint under a label, a note). */
export const HINT = "text-ui-sm text-text-muted";
/** A mono field (commands, names). */
export const MONO_FIELD = "h-8 font-mono text-ui-sm md:text-ui-sm";
/** A native select drawn like the sheet's pickers. */
export const NATIVE_SELECT =
  "h-8 rounded-md border border-sidebar-line bg-transparent px-2 text-ui-sm text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50";
/** A quiet text button (Reset, Use detected). */
export const QUIET_LINK = "min-h-6 text-ui-sm text-text-muted hover:text-text disabled:pointer-events-none disabled:opacity-50";

const STEP =
  "flex size-6 items-center justify-center rounded-md text-text-muted hover:bg-s3-fill hover:text-text disabled:pointer-events-none disabled:opacity-40";

/**
 * − value + in one quiet pill (the design's `.s3-step`). Testids: `testId`, `testId-dec`,
 * `testId-inc` (or `ids`). `value` null while it loads (both buttons off).
 */
export function Stepper({
  testId,
  ids,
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
  readonly ids?: { readonly dec: string; readonly inc: string };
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
        data-testid={ids?.dec ?? `${testId}-dec`}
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
        data-testid={ids?.inc ?? `${testId}-inc`}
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
  /** May return the save's refusal (a string): the switch then shows the stored value again. */
  readonly onChange: (checked: boolean) => unknown;
  readonly className?: string;
  readonly id?: string;
  readonly "data-testid"?: string;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
  readonly "aria-describedby"?: string;
}) {
  // Shown at once (a save follows); the stored value takes over when it comes back.
  const [shown, setShown] = useOptimistic(checked);
  return (
    <span className={cn("relative inline-flex h-6 w-10 shrink-0", className)}>
      <input
        type="checkbox"
        {...props}
        checked={shown}
        disabled={disabled}
        onChange={(e) => {
          setShown(e.target.checked);
          void Promise.resolve(onChange(e.target.checked)).then((r) => {
            if (typeof r === "string") setShown(checked);
          });
        }}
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

/** A 24×24 px hit-target radio button (`CheckSwitch` pattern; satisfies WCAG 2.5.8 hit-target floor). */
export function CheckRadio({
  className,
  ...props
}: Omit<ComponentProps<"input">, "type" | "className"> & { readonly className?: string }) {
  return (
    <span className={cn("relative inline-flex size-6 shrink-0 items-center justify-center", className)}>
      <input
        type="radio"
        {...props}
        className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none size-4 rounded-full border border-border-strong bg-bg transition-colors peer-checked:border-text peer-checked:bg-text peer-disabled:opacity-50 peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute size-1.5 rounded-full bg-bg opacity-0 transition-opacity peer-checked:opacity-100"
      />
    </span>
  );
}

/** A 24×24 px hit-target checkbox (`CheckSwitch` pattern; satisfies WCAG 2.5.8 hit-target floor). */
export function CheckBox({
  className,
  ...props
}: Omit<ComponentProps<"input">, "type" | "className"> & { readonly className?: string }) {
  return (
    <span className={cn("relative inline-flex size-6 shrink-0 items-center justify-center", className)}>
      <input
        type="checkbox"
        {...props}
        className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none flex size-4 items-center justify-center rounded-sm border border-border-strong bg-bg text-bg transition-colors peer-checked:border-text peer-checked:bg-text peer-disabled:opacity-50 peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50"
      />
      <Icon
        name="check"
        size="auto"
        aria-hidden="true"
        className="pointer-events-none absolute size-3 text-bg opacity-0 transition-opacity peer-checked:opacity-100"
      />
    </span>
  );
}

/**
 * A value shown as picked at once, before its save comes back: `set` shows it; a new `value` (the
 * stored one, from the server) replaces it.
 */
export function useOptimistic<T>(value: T): readonly [T, (next: T) => void] {
  const [shown, setShown] = useState(value);
  useEffect(() => setShown(value), [value]);
  return [shown, setShown] as const;
}

/** A label-left / control-right row. `hint`: one short sub-line, only where a value is unclear. */
export function Row({
  label,
  hint,
  children,
  className,
  labelId,
  testId,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly labelId?: string;
  readonly testId?: string;
}) {
  return (
    <div data-slot="setting-row" data-testid={testId} className={cn("flex min-h-12 items-center justify-between gap-3 px-3.5 py-2", className)}>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span id={labelId} className="text-ui-base text-text">
          {label}
        </span>
        {hint === undefined || hint === null ? null : <span className={HINT}>{hint}</span>}
      </div>
      {children === undefined ? null : <div className="flex min-w-0 shrink-0 items-center justify-end gap-2">{children}</div>}
    </div>
  );
}

/** A row that holds a block (a box, a list): its label above, the content under it. */
export function BlockRow({
  label,
  hint,
  aside,
  htmlFor,
  children,
  testId,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly aside?: ReactNode;
  readonly htmlFor?: string;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  return (
    <div data-slot="setting-row" data-testid={testId} className="flex flex-col gap-1.5 px-3.5 py-2.5">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <label htmlFor={htmlFor} className="text-ui-base text-text">
          {label}
        </label>
        {aside}
      </div>
      {children}
      {hint === undefined || hint === null ? null : <span className={HINT}>{hint}</span>}
    </div>
  );
}

/** A refused value's reason, under its row. */
export function FieldError({ error, testId }: { readonly error: string | null; readonly testId?: string }) {
  if (error === null) return null;
  return (
    <span role="alert" data-testid={testId} className="text-ui-sm text-danger">
      {error}
    </span>
  );
}

/** "Reset": shown only where a value differs from its default. */
export function ResetLink({ testId, disabled, onReset }: { readonly testId: string; readonly disabled?: boolean; readonly onReset: () => void }) {
  return (
    <button type="button" data-testid={testId} disabled={disabled} onClick={onReset} className={QUIET_LINK}>
      Reset
    </button>
  );
}

/**
 * "More": the group's rarely used rows, folded away. Opens by itself when the sheet was opened at
 * one of the groups it `holds`. Its rows stay mounted while closed (their values load with the group).
 */
export function More({ testId, holds = [], label = "More", children }: { readonly testId: string; readonly holds?: readonly string[]; readonly label?: string; readonly children: ReactNode }) {
  const { focus } = useSettingsSheet();
  const held = focus !== null && holds.includes(focus);
  const [open, setOpen] = useState(held);
  // Opened once per deep link: the owner can still fold it after.
  const handled = useRef(held ? focus : null);
  useEffect(() => {
    if (!held || handled.current === focus) return;
    handled.current = focus;
    setOpen(true);
  }, [held, focus]);
  return (
    <>
      <button
        type="button"
        data-slot="setting-row"
        data-testid={testId}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex h-10 items-center gap-1.5 px-3.5 text-left text-ui-sm text-text-muted outline-none hover:text-text focus-visible:bg-s3-fill focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <Icon name="chevronRight" size="sm" aria-hidden="true" className={cn("transition-transform", open && "rotate-90")} />
        {label}
      </button>
      <div data-slot="more-body" hidden={!open} className="flex flex-col">
        {children}
      </div>
    </>
  );
}

/** A group's "Saved" after a save; `flash()` shows it for a moment. */
export function useSavedFlash(): { readonly shown: boolean; readonly flash: () => void } {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const flash = useCallback(() => {
    setShown(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(false), 2_000);
  }, []);
  return { shown, flash };
}

/** The small "Saved" in a group's header. */
export function SavedMark({ shown, testId }: { readonly shown: boolean; readonly testId: string }) {
  return (
    <span data-testid={testId} role="status" className={cn("flex items-center gap-1 text-ui-sm text-text-muted transition-opacity", shown ? "opacity-100" : "opacity-0")}>
      {shown ? (
        <>
          <Icon name="check" size="sm" aria-hidden="true" />
          Saved
        </>
      ) : null}
    </span>
  );
}

/**
 * A text value saved on blur or Enter (a box: on blur or Cmd/Ctrl+Enter). `commit` gets the draft
 * and returns the reason it was refused, or null. A draft still unsaved when the sheet closes is
 * committed then. `stored` changing from outside replaces the draft while it is unedited.
 */
export function useCommitted(
  stored: string,
  commit: (draft: string) => Promise<string | null> | string | null,
  { multiline = false }: { readonly multiline?: boolean } = {},
) {
  const [draft, setDraft] = useState(stored);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const last = useRef(stored);
  /** The draft a commit sent: the stored value it brings back (normalized) replaces it, unless typed on since. */
  const sent = useRef<string | null>(null);
  /** The last draft committed: the unmount save does not send it again. */
  const committed = useRef<string | null>(null);
  const latest = useRef({ draft, stored, commit });
  latest.current = { draft, stored, commit };
  useEffect(() => {
    if ((sent.current !== null && latest.current.draft === sent.current) || latest.current.draft === last.current) setDraft(stored);
    sent.current = null;
    last.current = stored;
    // Only a new stored value replaces an unedited draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);
  const run = useCallback(async (): Promise<void> => {
    const { draft: d, stored: s, commit: c } = latest.current;
    if (d === s) {
      setError(null);
      return;
    }
    setBusy(true);
    sent.current = d;
    committed.current = d;
    const refused = await c(d);
    if (refused !== null) {
      sent.current = null;
      committed.current = null;
    }
    setBusy(false);
    setError(refused);
  }, []);
  // The sheet closed (or the group unmounted) with an edit still in the field: save it.
  useEffect(
    () => () => {
      const { draft: d, stored: s, commit: c } = latest.current;
      if (d !== s && d !== committed.current) void c(d);
    },
    [],
  );
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    if (multiline && !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    void run();
  };
  return {
    draft,
    setDraft,
    error,
    setError,
    busy,
    commit: run,
    props: {
      value: draft,
      onChange: (e: { target: { value: string } }) => {
        setDraft(e.target.value);
        setError(null);
      },
      onBlur: () => void run(),
      onKeyDown,
      "aria-invalid": error !== null,
    },
  } as const;
}

/**
 * Runs saves one after another (a blur's save, then a switch's): each starts once the one before
 * it is done, so one built from the newest stored value never races another.
 */
export function useSerial(): <T>(task: () => Promise<T>) => Promise<T> {
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  return useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = chain.current.then(task, task);
    chain.current = next.catch(() => undefined);
    return next;
  }, []);
}

/** What the sheet offers its groups. */
export interface SettingsSheetApi {
  readonly projectId: string;
  /** A page (a column's, a rule's) has (or no longer has) unsaved edits. */
  readonly setDirty: (group: string, dirty: boolean) => void;
  /** Close the sheet (a row that hands over to another dialog). */
  readonly close: () => void;
  /** The group the sheet was opened at (a deep link), or null. */
  readonly focus: string | null;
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
