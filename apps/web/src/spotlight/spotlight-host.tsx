import { type ComponentType, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { matchShortcut } from "@/dock/shortcuts";
import { focusLauncherSearch } from "@/side/side-keys";
import { SPOTLIGHT_SHORTCUT_ID } from "./constants";
import type { SpotlightDialog as SpotlightDialogType } from "./spotlight-dialog";

type SpotlightDialogProps = Parameters<typeof SpotlightDialogType>[0];
let loadedDialog: ComponentType<SpotlightDialogProps> | null = null;
let loadingDialog: Promise<ComponentType<SpotlightDialogProps>> | null = null;
const loadSpotlightDialog = (): Promise<ComponentType<SpotlightDialogProps>> => {
  loadingDialog ??= import("./spotlight-dialog").then(
    (m) => {
      loadedDialog = m.SpotlightDialog;
      return m.SpotlightDialog;
    },
    (error: unknown) => {
      loadingDialog = null;
      throw error;
    },
  );
  return loadingDialog;
};

/** Prefetches the Spotlight chunk in idle time after the launch screen clears so ⌘K opens synchronously. */
export const preloadSpotlightDialog = (): void => {
  if (loadedDialog === null) void loadSpotlightDialog().catch(() => undefined);
};

/*
 * The one Spotlight (phase 10). The host is mounted once by the app and owns the `open` state;
 * there is never a second dialog: ⌘K while open only puts the caret back in the input. ⌘K is
 * caught by the host's own capture-phase listener on `window`, which runs before any element's
 * handler, so a focused xterm never swallows it. Opening commits synchronously (`flushSync`) and
 * the host then focuses the input itself, synchronously, in the same keydown, so the keys typed
 * right after ⌘K land in the input (the input has no `autoFocus`: see spotlight-dialog.tsx).
 * While another modal dialog is open, ⌘K does nothing (review P10-M5).
 */

let opener: ((initial?: string) => void) | null = null;

/**
 * Every modal dialog: `components/ui/dialog`'s `DialogContent`, the app's only modal primitive
 * (Radix sets no `aria-modal`, so its slot is the mark).
 */
const MODAL_DIALOG_SELECTOR = '[data-slot="dialog-content"]';
const SPOTLIGHT_TEST_ID = "spotlight";
/** The dock panel an element sits in (chat, terminal, board…). */
const PANEL_SELECTOR = "[data-panel-id]";

/**
 * Review P10-M5: a modal confirm (remove a worktree, delete a card…) is open. The Spotlight
 * never stacks over one: a pick would navigate underneath while the confirm stays open.
 */
const otherModalOpen = (): boolean =>
  [...document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR)].some(
    (el) => el.dataset.testid !== SPOTLIGHT_TEST_ID,
  );

/** Opens the Spotlight, with `initial` in its input when given; a no-op before the app mounted. */
export const openSpotlight = (initial?: string): void => {
  opener?.(initial);
};

export function SpotlightHost() {
  const [open, setOpen] = useState(false);
  const [initialQuery, setInitialQuery] = useState("");
  const [bodyKey, setBodyKey] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** The element focused before the dialog opened; focus returns there on close. */
  const restoreFocus = useRef<HTMLElement | null>(null);
  /** That element's dock panel: where focus goes when the element itself is gone (review P10-M6). */
  const restorePanel = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);
  openRef.current = open;

  useEffect(() => {
    const show = (initial?: string): void => {
      if (openRef.current && initial === undefined) {
        const input = inputRef.current;
        input?.focus();
        input?.select();
        return;
      }
      if (!openRef.current) {
        if (otherModalOpen()) return;
        const active = document.activeElement;
        restoreFocus.current = active instanceof HTMLElement && active !== document.body ? active : null;
        restorePanel.current = restoreFocus.current?.closest<HTMLElement>(PANEL_SELECTOR) ?? null;
      }
      flushSync(() => {
        setInitialQuery(initial ?? "");
        setBodyKey((k) => k + 1);
        setOpen(true);
      });
      openRef.current = true;
      inputRef.current?.focus();
    };
    opener = show;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (matchShortcut(e) !== SPOTLIGHT_SHORTCUT_ID) return;
      e.preventDefault();
      e.stopPropagation();
      // In the side column's "Open" page, ⌘K is that page's search (its field shows the key).
      if (!openRef.current && focusLauncherSearch()) return;
      show();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      if (opener === show) opener = null;
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, []);

  const [DialogComp, setDialogComp] = useState<ComponentType<SpotlightDialogProps> | null>(() => loadedDialog);
  // Read module-level `loadedDialog` directly too so an idle prefetch that settled after mount
  // renders synchronously inside `show()`'s `flushSync` (keeping `inputRef.current.focus()` instant).
  const ActiveDialog = DialogComp ?? loadedDialog;
  useEffect(() => {
    if (!open || ActiveDialog !== null) return;
    let alive = true;
    void loadSpotlightDialog().then(
      (comp) => {
        if (alive) setDialogComp(() => comp);
      },
      () => {
        // Reset open state if the chunk fails to load so `⌘K` never wedges permanently.
        if (alive) {
          openRef.current = false;
          setOpen(false);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [open, ActiveDialog]);

  // If ⌘K opened before the idle prefetch finished, focus the input as soon as the dialog mounts.
  useLayoutEffect(() => {
    if (open && ActiveDialog !== null) inputRef.current?.focus();
  }, [open, ActiveDialog, bodyKey]);

  // Keep `<ActiveDialog>` mounted once loaded so Radix Dialog's `onCloseAutoFocus` always runs on
  // close (restoring focus to the opener and running any picked action queued in `pending`).
  if (ActiveDialog === null) return null;
  return (
    <ActiveDialog
      open={open}
      initialQuery={initialQuery}
      bodyKey={bodyKey}
      inputRef={inputRef}
      restoreFocus={restoreFocus}
      restorePanel={restorePanel}
      onOpenChange={(next) => {
        openRef.current = next;
        setOpen(next);
      }}
    />
  );
}
