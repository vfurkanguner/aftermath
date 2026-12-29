import { normaliseTypedUrl } from "@aftermath/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useAppSettings } from "@/data/accounts";
import { OVERLAY_ROOT_ID } from "@/components/ui/overlay-root";
import { useThreadMeta } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { SideTab } from "../side-tabs-store";
import { bridge, dismissBrowserDownload, refreshBrowserState, useBrowserDownload, useBrowserState } from "./browser-store";
import { CHROME_IMPORT_COPY, maybeAskChromeImport, useChromeImportStatus } from "./chrome-import-store";
import { BrandLogo } from "@/components/brand-logo";
import { Icon } from "@/components/ui/icon";

/*
 * The Browser side-panel kind (spec 2026-12-07 §1): a toolbar (back, forward, reload or stop, the
 * address, DevTools) over a placeholder the desktop main draws this tab's browser view on (one view
 * per Browser tab: its own page, history and title). A native
 * view always draws above the page's HTML, so it is taken off the window whenever the placeholder
 * cannot be seen: the tab unmounted, the window hidden, or a dialog or menu open anywhere.
 */

export const BROWSER_KIND_TITLE = "Browser";
const ADDRESS_LABEL = "Address";
const ADDRESS_PLACEHOLDER = "Type an address (localhost:5173, example.com)";
const REFUSED_COPY = "Only http:// and https:// addresses open here.";
/** The browser's own keys, with ⌘. */
const PAGE_KEYS: Readonly<Record<string, "reload" | "back" | "forward">> = { r: "reload", "[": "back", "]": "forward" };
const EMPTY_COPY = "Type an address above, or ask Claude to open a page.";
const NO_BRIDGE_COPY = "The browser is available in this Mac's own Aftermath window.";
/** What the download notice says of a page's file (saved into ~/Downloads, never opened). */
export const downloadNote = (d: BrowserDownload): string => {
  switch (d.state) {
    case "progressing":
      return `Downloading ${d.name} to Downloads…`;
    case "completed":
      return `Downloaded ${d.name} to Downloads`;
    case "cancelled":
      return `Download of ${d.name} cancelled`;
    case "interrupted":
      return `Download of ${d.name} failed`;
  }
};
const REVEAL_COPY = "Show in Finder";

/**
 * Overlays that sit above the page: portaled dialogs, alert dialogs, menus, list boxes, and any
 * popper content (popovers, hover cards, tooltips: spec §3.4), which a native view would cover.
 */
const OVERLAY_SELECTOR = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper]';

const overlayOpen = (): boolean => {
  const containers = [document.body, document.getElementById(OVERLAY_ROOT_ID)];
  for (const container of containers) {
    if (container === null) continue;
    for (const child of Array.from(container.children)) {
      if (child.id === "root" || child.id === OVERLAY_ROOT_ID) continue;
      if (child.matches(OVERLAY_SELECTOR) || child.querySelector(OVERLAY_SELECTOR) !== null) return true;
    }
  }
  return false;
};

/** Whether a portaled dialog or menu is open (the view must leave the window meanwhile). */
const useOverlayOpen = (): boolean => {
  const [open, setOpen] = useState(overlayOpen);
  useEffect(() => {
    const check = (): void => setOpen(overlayOpen());
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true });
    const root = document.getElementById(OVERLAY_ROOT_ID);
    if (root !== null) observer.observe(root, { childList: true, subtree: true });
    check();
    return () => observer.disconnect();
  }, []);
  return open;
};

/** Whether the window can be seen (a minimised or hidden window shows no view). */
const useWindowShown = (): boolean => {
  const [shown, setShown] = useState(() => window.aftermathShell?.windowShown?.() ?? true);
  useEffect(() => window.aftermathShell?.onWindowShown?.(setShown), []);
  return shown;
};

const hasPage = (url: string | undefined): boolean => url !== undefined && url !== "" && url !== "about:blank";

export function BrowserTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const b = bridge();
  const state = useBrowserState(chat.key, tab.id);
  const download = useBrowserDownload(chat.key, tab.id);
  const covered = useOverlayOpen();
  const windowShown = useWindowShown();
  const host = useRef<HTMLDivElement>(null);
  const [address, setAddress] = useState(state?.url ?? "");
  const [editing, setEditing] = useState(false);
  const [refused, setRefused] = useState(false);

  useEffect(() => refreshBrowserState(chat.key, tab.id), [chat.key, tab.id]);
  // Chrome session import: the first browser pane asks once (never again once answered). A pane
  // restored at launch can mount before the settings arrive: their arrival runs the check again.
  const browserPrefs = useAppSettings()?.browser;
  useEffect(() => {
    if (b !== undefined) maybeAskChromeImport();
  }, [b, browserPrefs]);
  const signedIn = useChromeImportStatus().projects.includes(chat.projectId);
  // The field follows the page unless the owner is typing in it.
  useEffect(() => {
    if (!editing) setAddress(hasPage(state?.url) ? (state?.url ?? "") : "");
  }, [state?.url, editing]);

  // Where its thread works: gone to another machine or back, the view is shown anew, and asked for that one's session.
  const move = useThreadMeta(chat.key)?.move;
  const machine = move?.state === "moved" ? (move.peer?.hostId ?? "") : null;

  const visible = b !== undefined && hasPage(state?.url) && !covered && windowShown;

  // The view sits exactly over the placeholder while it can be seen; off the window otherwise.
  useEffect(() => {
    const el = host.current;
    if (b === undefined || el === null) return;
    if (!visible) {
      b.hide(chat.key, tab.id);
      return;
    }
    let last = "";
    const report = (): void => {
      const r = el.getBoundingClientRect();
      const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
      const key = `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`;
      if (key === last) return;
      last = key;
      if (rect.width < 2 || rect.height < 2) b.hide(chat.key, tab.id);
      else b.show(chat.key, tab.id, chat.projectId, rect);
    };
    const observer = new ResizeObserver(report);
    // Observe `el` plus its layout ancestors so sidebar/split slides that only shift x/y still
    // report immediately without a continuous 4 Hz `setInterval` polling loop.
    for (let node: HTMLElement | null = el; node !== null && node !== document.documentElement; node = node.parentElement) {
      observer.observe(node);
    }
    window.addEventListener("resize", report);
    window.addEventListener("transitionend", report, true);
    report();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
      window.removeEventListener("transitionend", report, true);
      b.hide(chat.key, tab.id);
    };
  }, [b, visible, chat.key, tab.id, chat.projectId, machine]);

  if (b === undefined) {
    return (
      <div data-testid="browser-tab" data-tab-id={tab.id} className="flex h-full items-center justify-center p-4 text-center text-xs text-text-muted">
        {NO_BRIDGE_COPY}
      </div>
    );
  }

  const go = (e: FormEvent): void => {
    e.preventDefault();
    const url = normaliseTypedUrl(address);
    if (url === null) {
      setRefused(true);
      return;
    }
    setRefused(false);
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur();
    void b.navigate(chat.key, tab.id, chat.projectId, url).then((ok) => setRefused(!ok));
  };

  const loading = state?.loading === true;
  const page = hasPage(state?.url);
  return (
    <div
      data-testid="browser-tab"
      data-tab-id={tab.id}
      data-state={!page ? "empty" : loading ? "loading" : "ready"}
      data-shown={visible ? "true" : "false"}
      data-discarded={state?.discarded === true ? "true" : "false"}
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(e) => {
        // As in the page itself (the desktop shell's `PAGE_ACTIONS`).
        const action = !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey ? undefined : PAGE_KEYS[e.key];
        if (action === undefined) return;
        e.preventDefault();
        b.action(chat.key, tab.id, action);
      }}
    >
      <form onSubmit={go} className="flex shrink-0 items-center gap-1 border-b border-border py-1.5 pr-2">
        <Button
          type="button"
          data-testid="browser-back"
          variant="ghost"
          size="icon-xs"
          aria-label="Back"
          disabled={state?.canGoBack !== true}
          onClick={() => b.action(chat.key, tab.id, "back")}
        >
          <Icon name="arrowLeft" size="auto" />
        </Button>
        <Button
          type="button"
          data-testid="browser-forward"
          variant="ghost"
          size="icon-xs"
          aria-label="Forward"
          disabled={state?.canGoForward !== true}
          onClick={() => b.action(chat.key, tab.id, "forward")}
        >
          <Icon name="arrowRight" size="auto" />
        </Button>
        <Button
          type="button"
          data-testid="browser-reload"
          variant="ghost"
          size="icon-xs"
          aria-label={loading ? "Stop" : "Reload"}
          disabled={!page}
          onClick={() => b.action(chat.key, tab.id, loading ? "stop" : "reload")}
        >
          {loading ? <Icon name="close" size="auto" /> : <Icon name="reload" size="auto" />}
        </Button>
        <input
          data-testid="browser-address"
          aria-label={ADDRESS_LABEL}
          placeholder={ADDRESS_PLACEHOLDER}
          value={address}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onFocus={(e) => {
            setEditing(true);
            e.currentTarget.select();
          }}
          onBlur={() => setEditing(false)}
          onChange={(e) => {
            setAddress(e.target.value);
            setRefused(false);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            setEditing(false);
            setAddress(hasPage(state?.url) ? (state?.url ?? "") : "");
            e.currentTarget.blur();
          }}
          className="h-6 min-w-0 flex-1 rounded-md border border-border bg-surface px-2 text-xs text-text outline-none placeholder:text-text-muted focus-visible:ring-1 focus-visible:ring-ring"
        />
        {signedIn ? (
          <span
            data-testid="browser-chrome-marker"
            title={CHROME_IMPORT_COPY.markerTitle}
            aria-label={CHROME_IMPORT_COPY.marker}
            role="img"
            className="inline-flex size-6 shrink-0 items-center justify-center"
          >
            <BrandLogo id="chrome" size="sm" />
          </span>
        ) : null}
        <Button
          type="button"
          data-testid="browser-devtools"
          variant="ghost"
          size="icon-xs"
          aria-label="DevTools"
          title="DevTools"
          disabled={!page}
          onClick={() => b.action(chat.key, tab.id, "devtools")}
        >
          <Icon name="bug" size="auto" />
        </Button>
      </form>
      {state?.error != null && state.error !== "" && !(refused && editing) ? (
        <div data-testid="browser-error" role="alert" className="shrink-0 px-2 py-1 text-xs text-danger">
          {state.error}
        </div>
      ) : refused ? (
        <div data-testid="browser-refused" role="alert" className="shrink-0 px-2 py-1 text-xs text-danger">
          {REFUSED_COPY}
        </div>
      ) : null}
      {download !== undefined ? (
        <div
          data-testid="browser-download"
          data-state={download.state}
          role="status"
          title={download.path}
          className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1 text-xs text-text"
        >
          <Icon name="download" size="auto" />
          <span className={cn("min-w-0 flex-1 truncate", download.state !== "completed" && download.state !== "progressing" && "text-danger")}>
            {downloadNote(download)}
          </span>
          {download.state === "completed" ? (
            <Button type="button" data-testid="browser-download-reveal" variant="ghost" size="xs" onClick={() => b.revealDownload(download.id)}>
              {REVEAL_COPY}
            </Button>
          ) : null}
          <Button
            type="button"
            data-testid="browser-download-dismiss"
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss"
            onClick={() => dismissBrowserDownload(chat.key, tab.id)}
          >
            <Icon name="close" size="auto" />
          </Button>
        </div>
      ) : null}
      <span data-testid="browser-title" className="sr-only">
        {state?.title ?? ""}
      </span>
      <div ref={host} data-testid="browser-view" className={cn("relative min-h-0 flex-1", !page && "flex items-center justify-center")}>
        {page ? null : <p className="p-4 text-center text-xs text-text-muted">{EMPTY_COPY}</p>}
      </div>
    </div>
  );
}
