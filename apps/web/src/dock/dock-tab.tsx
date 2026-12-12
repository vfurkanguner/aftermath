import type { DockviewPanelApi } from "dockview-react";
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { ContextMenu, ContextMenuTrigger, isContextMenuKey } from "@/components/ui/context-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { useDockLayoutVersion } from "./tab-actions";
import { TabMenuContent } from "./tab-menu";

const MIDDLE_BUTTON = 1;
/** dockview's element around a tab component: the one with role="tab" that takes focus. */
const DV_TAB_SELECTOR = ".dv-tab";
/** What the focused tab tells a screen reader about its menu (`isContextMenuKey`). */
const MENU_KEYS = "Shift+F10 ContextMenu";

export interface DockTabProps {
  readonly api: DockviewPanelApi;
  readonly title: string;
  /** Extra `data-*` attributes on the tab root (thread id, kind, terminal id). */
  readonly attrs?: Readonly<Record<`data-${string}`, string | undefined>>;
  /** Drawn before the title: a status dot. */
  readonly leading?: ReactNode;
  /** The kind's icon: a pinned tab shows it alone (UI 6). */
  readonly icon: IconName;
  /** Draw the icon before the title on an unpinned tab too (Usage, Settings). */
  readonly showIcon?: boolean;
}

/** Opens the tab menu at a point, as a right click there would (Radix opens on `contextmenu`). */
const openMenuAt = (target: HTMLElement, x: number, y: number): void => {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
};

const isPinned = (api: DockviewPanelApi): boolean =>
  (api.getParameters() as { pinned?: unknown } | undefined)?.pinned === true;

/**
 * The one dock tab shell every panel kind uses: the active flag, the title, a close mark, a middle
 * click that closes, and (UI 6) the tab menu: a right click, Shift+F10 or the Menu key on the
 * focused tab, or the "…" mark. A pinned tab shows its icon only. The phase-4 helpers find tabs by
 * `dock-tab` and `dock-tab-close`.
 */
export function DockTab({ api, title, attrs, leading, icon, showIcon = false }: DockTabProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(api.isActive);
  const [pinned, setPinned] = useState(() => isPinned(api));
  /** The menu was opened from the keyboard: closing it gives focus back to the tab. */
  const byKey = useRef(false);
  useEffect(() => {
    setActive(api.isActive);
    setPinned(isPinned(api));
    const subs = [
      api.onDidActiveChange((e) => setActive(e.isActive)),
      api.onDidParametersChange(() => setPinned(isPinned(api))),
    ];
    return () => {
      for (const s of subs) s.dispose();
    };
  }, [api]);

  // The focused element is dockview's tab around this component, so its keys arrive there: the
  // menu keys open the menu at the tab, as ContextMenuTrigger does on a focusable trigger.
  // dockview builds a new `.dv-tab` around this component on every move (Move left/right, a pin,
  // Move to group, a drag) without remounting it: the host is looked up on each key, never kept.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const root = rootRef.current;
      const host = root?.closest<HTMLElement>(DV_TAB_SELECTOR);
      // Only the key on dockview's tab itself: the copy sent below has the root as its target.
      if (root === null || host === null || host === undefined || e.target !== host || !isContextMenuKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      byKey.current = true;
      // Through the trigger's own key handler, so the menu opens as a keyboard open (on its
      // first item) and at the tab, exactly as on any focusable ContextMenuTrigger.
      root.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, bubbles: true, cancelable: true }));
    };
    document.addEventListener("keydown", onKeyDown, { capture: true });
    return () => document.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  // The host's menu attributes, set again on the new host after every layout change (a move).
  const layoutVersion = useDockLayoutVersion();
  useEffect(() => {
    const host = rootRef.current?.closest<HTMLElement>(DV_TAB_SELECTOR);
    if (host === null || host === undefined) return;
    host.setAttribute("aria-haspopup", "menu");
    host.setAttribute("aria-keyshortcuts", MENU_KEYS);
    // A pinned tab shows only its icon, and a tab's children are presentational: the host carries
    // the name, or a screen reader would announce just "tab".
    if (pinned) host.setAttribute("aria-label", title);
    return () => {
      host.removeAttribute("aria-haspopup");
      host.removeAttribute("aria-keyshortcuts");
      if (pinned) host.removeAttribute("aria-label");
    };
  }, [layoutVersion, pinned, title]);

  const close = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    api.close();
  };

  /** Pointer presses on the marks must not start a tab drag or activate the tab first. */
  const stopPress = {
    onPointerDown: (e: { stopPropagation(): void }) => e.stopPropagation(),
    onMouseDown: (e: { stopPropagation(): void }) => e.stopPropagation(),
  };

  return (
    // Non-modal (as the sidebar's menus): a click elsewhere closes it and still does what it does.
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>
        <div
          ref={rootRef}
          // A pointer open leaves focus where the pointer puts it.
          onPointerDown={() => {
            byKey.current = false;
          }}
          data-testid="dock-tab"
          data-panel-id={api.id}
          {...attrs}
          data-active={active ? "true" : "false"}
          data-pinned={pinned ? "true" : "false"}
          title={title}
          className={
            pinned
              ? "group/tab flex h-full items-center gap-1 px-2.5"
              : "group/tab flex h-full max-w-[220px] items-center gap-2 pr-1.5 pl-3 text-ui-base"
          }
          onMouseDown={(e) => {
            // No autoscroll cursor on a middle press.
            if (e.button === MIDDLE_BUTTON) e.preventDefault();
          }}
          onAuxClick={(e) => {
            if (e.button === MIDDLE_BUTTON) close(e);
          }}
        >
          {pinned ? (
            <>
              <Icon name={icon} data-testid="dock-tab-pinned-icon" className="text-text-muted" />
              {leading}
            </>
          ) : (
            <>
              {showIcon ? <Icon name={icon} size="sm" className="text-text-muted" /> : null}
              {leading}
              {/*
                * At least 80 px: a click in the middle of a tab lands on its title (and activates
                * it), never on the "…" or the close mark beside a short title.
                */}
              <span className="min-w-20 flex-1 truncate">{title}</span>
              {/*
                * Not buttons: dockview puts role="tab" on the element around this component, and a
                * tab's children are presentational, so a focusable control inside it is
                * nested-interactive (the audit's G02). The marks are pointer affordances only; the
                * keyboard opens the menu with Shift+F10 or the Menu key on the focused tab, and closes
                * a tab with Delete or Backspace (dockview's tablist), ⌘W and the ⌘K "Close tab".
                * 24 px squares (the audit's hit-target floor).
                */}
              <span
                data-testid="dock-tab-more"
                aria-hidden="true"
                // Takes no width until the tab is hovered (or its menu open): the title keeps it.
                className="hidden size-6 shrink-0 cursor-default items-center justify-center rounded text-text-muted group-hover/tab:flex group-data-[state=open]/tab:flex hover:bg-surface-2 hover:text-text"
                {...stopPress}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  if (rootRef.current !== null) openMenuAt(rootRef.current, r.left, r.bottom);
                }}
              >
                <Icon name="more" size="sm" />
              </span>
              <span
                data-testid="dock-tab-close"
                aria-hidden="true"
                className="flex size-6 shrink-0 cursor-default items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
                {...stopPress}
                onClick={close}
              >
                <Icon name="close" size="sm" />
              </span>
            </>
          )}
        </div>
      </ContextMenuTrigger>
      <TabMenuContent
        panelId={api.id}
        onCloseAutoFocus={(e) => {
          // The trigger is not focusable: focus goes back to dockview's tab when the keyboard
          // opened the menu, and stays where an action put it otherwise (a moved tab, a dialog).
          e.preventDefault();
          if (!byKey.current) return;
          byKey.current = false;
          const host = rootRef.current?.closest<HTMLElement>(DV_TAB_SELECTOR);
          if (host?.isConnected === true && document.activeElement === document.body) host.focus();
        }}
      />
    </ContextMenu>
  );
}
