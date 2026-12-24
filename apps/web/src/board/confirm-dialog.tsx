import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** The buttons of the drawn dialogs: 34 px tall. */
const ACTION = "h-8.5 rounded-md px-3.5 text-ui-sm";

/**
 * A two-button confirmation (`confirm-dialog`). Closing it any other way (Escape, the overlay)
 * is a cancel. `children` go between the text and the buttons (a checkbox, a second note);
 * `instead` is a milder way out, between Cancel and the action (Archive instead).
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  danger = false,
  busy = false,
  instead,
  testId = "confirm-dialog",
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  instead?: { readonly label: string; readonly onSelect: () => void } | undefined;
  testId?: string;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent
        data-testid={testId}
        showCloseButton={false}
        className="flex max-w-105 flex-col gap-0 rounded-bubble border-sidebar-line bg-bg sm:max-w-105"
        {...(description === undefined ? { "aria-describedby": undefined } : {})}
      >
        <DialogHeader className="gap-1.25 text-left">
          <DialogTitle className="text-ui-title font-semibold">{title}</DialogTitle>
          {description === undefined ? null : (
            <DialogDescription data-testid={`${testId}-text`} className="text-ui-row">
              {description}
            </DialogDescription>
          )}
        </DialogHeader>
        {children == null ? null : <div className="mt-3.5 flex flex-col gap-4.5">{children}</div>}
        <DialogFooter className="mt-5.5">
          <Button type="button" variant="ghost" className={cn(ACTION, "text-text-muted")} data-testid={`${testId}-cancel`} onClick={onCancel}>
            {cancelLabel}
          </Button>
          {instead === undefined ? null : (
            <Button type="button" variant="ghost" className={cn(ACTION, "bg-s3-fill")} data-testid={`${testId}-instead`} disabled={busy} onClick={instead.onSelect}>
              {instead.label}
            </Button>
          )}
          <Button
            type="button"
            variant={danger ? "destructive" : "default"}
            className={cn(ACTION, "font-semibold")}
            data-testid={`${testId}-confirm`}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
