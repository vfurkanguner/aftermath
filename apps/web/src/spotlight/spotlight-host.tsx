import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { matchShortcut } from "@/dock/shortcuts";
import { SPOTLIGHT_SHORTCUT_ID } from "./constants";
import { SpotlightDialog } from "./spotlight-dialog";

/*
 * The one Spotlight (phase 10). The host is mounted once by the app and owns the `open` state;
 * there is never a second dialog: ⌘K while open only puts the caret back in the input. ⌘K is
 * caught by the host's own capture-phase listener on `window`, which runs before any element's
 * handler, so a focused xterm never swallows it. Opening commits synchronously (`flushSync`) and
 * the host then focuses the input itself, synchronously, in the same keydown, so the keys typed
 * right after ⌘K land in the input (the input has no `autoFocus`: see spotlight-dialog.tsx).
 */

let opener: ((initial?: string) => void) | null = null;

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
        const active = document.activeElement;
        restoreFocus.current = active instanceof HTMLElement && active !== document.body ? active : null;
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
      show();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      if (opener === show) opener = null;
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, []);

  return (
    <SpotlightDialog
      open={open}
      initialQuery={initialQuery}
      bodyKey={bodyKey}
      inputRef={inputRef}
      restoreFocus={restoreFocus}
      onOpenChange={(next) => {
        openRef.current = next;
        setOpen(next);
      }}
    />
  );
}
