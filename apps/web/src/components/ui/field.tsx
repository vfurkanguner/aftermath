import * as React from "react";
import { cn } from "@/lib/utils";

/*
 * Field: a label above its control (a form: text inputs, a textarea, a select that needs room).
 * SettingRow: a label on the left, the control on the right (a settings list: a switch, a short
 * select, a button). Both tie the label and hint to the control by id, so a screen reader reads
 * them with it.
 */

type ControlProps = { id?: string; "aria-describedby"?: string; "aria-labelledby"?: string };

/**
 * Hands the control its id and describedby (the hint), whatever control it is. A control that
 * brings its own id keeps it (the label points at it), and its own describedby is kept before ours.
 */
const useIds = (
  control: React.ReactElement<ControlProps> | undefined,
  hint: React.ReactNode | undefined,
  error: React.ReactNode | undefined,
) => {
  const id = React.useId();
  const hintId = hint === undefined ? undefined : `${id}-hint`;
  const errorId = error === undefined ? undefined : `${id}-error`;
  const own = control?.props["aria-describedby"];
  const describedBy = [own, hintId, errorId].filter(Boolean).join(" ") || undefined;
  return { id: control?.props.id ?? `${id}-control`, labelId: `${id}-label`, hintId, errorId, describedBy };
};

const withIds = (children: React.ReactElement<ControlProps>, id: string, describedBy: string | undefined) =>
  React.cloneElement(children, { id, "aria-describedby": describedBy });

/**
 * Label above the control, the hint (or error) below it. `children`: one control element.
 * `size="sm"`: a 12 px label (UI v2 dialogs: Create org).
 */
function Field({
  label,
  hint,
  error,
  size = "default",
  className,
  children,
}: {
  readonly label: React.ReactNode;
  readonly hint?: React.ReactNode;
  readonly error?: React.ReactNode;
  readonly size?: "default" | "sm";
  readonly className?: string;
  readonly children: React.ReactElement<ControlProps>;
}) {
  const ids = useIds(children, hint, error);
  return (
    <div data-slot="field" data-invalid={error === undefined ? undefined : true} className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={ids.id} className={cn("font-medium text-text", size === "sm" ? "text-ui-sm" : "text-ui-base")}>
        {label}
      </label>
      {withIds(children, ids.id, ids.describedBy)}
      {hint === undefined ? null : (
        <p id={ids.hintId} className="text-ui-sm text-text-muted">
          {hint}
        </p>
      )}
      {error === undefined ? null : (
        <p id={ids.errorId} className="text-ui-sm text-status-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** One row of a settings list: label and hint on the left, the control on the right. */
function SettingRow({
  label,
  hint,
  aside,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "children"> & {
  readonly label: React.ReactNode;
  readonly hint?: React.ReactNode;
  /**
   * Free content on the right when the row has no single control: a value, a badge, or a group
   * of controls that each carry their own name. Not tied to the label.
   */
  readonly aside?: React.ReactNode;
  readonly className?: string;
  /** One control element (it gets the label), or nothing for a read-only row. */
  readonly children?: React.ReactElement<ControlProps>;
}) {
  const ids = useIds(children, hint, undefined);
  return (
    <div data-slot="setting-row" className={cn("flex min-h-12 items-center justify-between gap-3 px-3.5 py-2.5", className)} {...props}>
      <div className="flex min-w-0 flex-col gap-0.5">
        {children === undefined ? (
          <span className="text-ui-base text-text">{label}</span>
        ) : (
          <label id={ids.labelId} htmlFor={ids.id} className="text-ui-base text-text">
            {label}
          </label>
        )}
        {hint === undefined ? null : (
          <span id={ids.hintId} className="text-ui-sm text-text-muted">
            {hint}
          </span>
        )}
      </div>
      {/* `aria-labelledby` as well as the label's `for`: a switch is a button, and a button's
          name should not hang on `<label>` association alone. */}
      {children === undefined ? null : React.cloneElement(withIds(children, ids.id, ids.describedBy), { "aria-labelledby": ids.labelId })}
      {aside === undefined ? null : <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">{aside}</div>}
    </div>
  );
}

export { Field, SettingRow };
