/** A modal dialog's content (`components/ui/dialog.tsx`): confirms, settings dialogs, the Spotlight. */
const MODAL_DIALOG_SELECTOR = '[data-slot="dialog-content"]';

/** Whether a modal dialog is open: window-level keys that move focus or layout wait for it to close. */
export const modalDialogOpen = (): boolean => document.querySelector(MODAL_DIALOG_SELECTOR) !== null;
