import type { DockviewPanelApi } from "dockview-react";
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { ContextMenu, ContextMenuTrigger, isContextMenuKey } from "@/components/ui/context-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { STATUS_GLYPH_LABEL, StatusGlyph, type StatusGlyphState } from "@/components/run-lamp";
import { cn } from "@/lib/utils";
import { isTabPinned, useDockLayoutVersion } from "./tab-actions";
import { TabMenuContent } from "./tab-menu";

const MIDDLE_BUTTON = 1;
/** dockview's element around a tab component: the one with role="tab" that takes focus. */
const DV_TAB_SELECTOR = ".dv-tab";
/** What the focused tab tells a screen reader about its menu (`isContextMenuKey`). */
const MENU_KEYS = "Shift+F10 ContextMenu";

export interface DockTabProps {
  readonly api: DockviewPanelApi;
  /** The tab's name: its tooltip, and its text unless `label` is given. */
  readonly title: string;
  /** Shorter visible text than the title (the Board tab reads "Board"; its title names the project). */
  readonly label?: string;
  /** Extra `data-*` attributes on the tab root (thread id, kind, terminal id). */
  readonly attrs?: Readonly<Record<`data-${string}`, string | undefined>>;
  /** What the tab's work is doing: a glyph before the title; on a pinned tab, a dot on its icon's corner. */
  readonly status?: DockTabStatus | null;
  /** Drawn before the title while there is no status: a chat's agent logo. */
  readonly leading?: ReactNode;
  /** A pinned tab's one mark, in place of its kind's icon: a chat's agent logo (16 px). */
  readonly pinnedMark?: ReactNode;
  /** Drawn after the title: the Board tab's muted count. */
  readonly trailing?: ReactNode;
  /** The kind's icon: a pinned tab shows it alone (UI 6). */
  readonly icon: IconName;
  /** Draw the icon before the title on an unpinned tab too (Board, Terminal, Usage, Settings). */
  readonly showIcon?: boolean;
}

export interface DockTabStatus {
  readonly state: Exclude<StatusGlyphState, "scheduled">;
  readonly testId: string;
  /** Overrides the state's default name. */
  readonly label?: string;
  readonly attrs?: Readonly<Record<`data-${string}`, string | undefined>>;
}

/** The corner dot: working breathes in the text colour, needs-you is amber, an ended shell a hollow ring. */
const LAMP_CLASS: Readonly<Record<DockTabStatus["state"], string>> = {
  running: "bg-text am-tab-lamp-running",
  "needs-you": "bg-status-waiting",
  failed: "bg-status-danger",
  idle: "border border-text-muted bg-bg",
};

/** From the panel: `api.getParameters()` is empty until the first change, so a restored pin read as unpinned. */
const isPinned = (api: DockviewPanelApi): boolean => isTabPinned(api.id);

/**
 * The one dock tab shell every panel kind uses: the active flag, the title, a close mark, a middle
 * click that closes, and (UI 6) the tab menu: a right click, Shift+F10 or the Menu key on the
 * focused tab. UI v3 (ChatSlack.dc.html): no per-tab "…"; the close mark shows
 * only on the shown or hovered tab, which then narrows its right inset from 12 to 4 px (the
 * strip's look, dock.css). The shown tab (`data-shown`) is the `--s3-fill-2` pill: its text at
 * 500 and its icon in the text colour. A pinned tab is a 30 px square
 * with one mark, its icon or its agent's logo, and its status as a dot on the corner; its name shows on
 * hover. The phase-4 helpers find tabs by
 * `dock-tab` and `dock-tab-close`.
 */
export function DockTab({ api, title, label, attrs, status = null, leading, pinnedMark, trailing, icon, showIcon = false }: DockTabProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(api.isActive);
  /** The group's shown tab (dockview's `dv-active-tab`), active group or not: it keeps its close mark. */
  const [shown, setShown] = useState(api.isVisible);
  const [pinned, setPinned] = useState(() => isPinned(api));
  /** The menu was opened from the keyboard: closing it gives focus back to the tab. */
  const byKey = useRef(false);
  useEffect(() => {
    setActive(api.isActive);
    setShown(api.isVisible);
    setPinned(isPinned(api));
    const subs = [
      api.onDidActiveChange((e) => setActive(e.isActive)),
      api.onDidVisibilityChange((e) => setShown(e.isVisible)),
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

  const statusName = status === null ? null : (status.label ?? STATUS_GLYPH_LABEL[status.state]);
  const pinnedName = statusName === null ? title : `${title}, ${statusName}`;

  // The host's menu attributes, set again on the new host after every layout change (a move).
  const layoutVersion = useDockLayoutVersion();
  useEffect(() => {
    const host = rootRef.current?.closest<HTMLElement>(DV_TAB_SELECTOR);
    if (host === null || host === undefined) return;
    host.setAttribute("aria-haspopup", "menu");
    host.setAttribute("aria-keyshortcuts", MENU_KEYS);
    // A pinned tab shows only its icon, and a tab's children are presentational: the host carries
    // the name, or a screen reader would announce just "tab".
    if (pinned) host.setAttribute("aria-label", pinnedName);
    return () => {
      host.removeAttribute("aria-haspopup");
      host.removeAttribute("aria-keyshortcuts");
      if (pinned) host.removeAttribute("aria-label");
    };
  }, [layoutVersion, pinned, pinnedName]);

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
          data-shown={shown ? "true" : "false"}
          data-pinned={pinned ? "true" : "false"}
          // A pinned tab's name is its own tooltip.
          title={pinned ? undefined : title}
          className={cn(
            pinned
              ? "group/tab flex h-full w-7.5 items-stretch"
              : cn(
                  "group/tab flex h-full max-w-55 items-center gap-2 text-ui-base",
                  // UI v3: 10 px left on every tab; 12 px right on an inactive one, 4 px around the
                  // close mark on the shown, hovered or menu-open tab.
                  shown ? "pr-1 pl-2.5" : "pr-3 pl-2.5 hover:pr-1 data-[state=open]:pr-1",
                ),
            shown ? "font-medium" : "font-normal",
          )}
          onMouseDown={(e) => {
            // No autoscroll cursor on a middle press.
            if (e.button === MIDDLE_BUTTON) e.preventDefault();
          }}
          onAuxClick={(e) => {
            if (e.button === MIDDLE_BUTTON) close(e);
          }}
        >
          {pinned ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span data-testid="dock-tab-pinned-icon" className={cn("relative flex flex-1 items-center justify-center", shown ? "text-text" : "text-text-muted")}>
                  {pinnedMark ?? <Icon name={icon} />}
                  {status === null ? null : (
                    <span
                      role="img"
                      aria-label={statusName ?? undefined}
                      data-testid={status.testId}
                      data-status-glyph={status.state}
                      {...status.attrs}
                      className={cn("dock-tab-lamp absolute right-1 bottom-1 size-1.5 rounded-full", LAMP_CLASS[status.state])}
                    />
                  )}
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>
                {pinnedName}
              </TooltipContent>
            </Tooltip>
          ) : (
            <>
              {showIcon ? (
                <Icon name={icon} size="sm" data-testid="dock-tab-icon" className={shown ? "text-text" : "text-text-muted"} />
              ) : null}
              {status === null ? leading : <StatusGlyph state={status.state} label={status.label} data-testid={status.testId} {...status.attrs} />}
              {/* At least 80 px: a click in the middle of a tab lands on its title (and activates it). */}
              <span className="min-w-20 flex-1 truncate">{label ?? title}</span>
              {trailing}
              {/*
                * Not a button: dockview puts role="tab" on the element around this component, and a
                * tab's children are presentational, so a focusable control inside it is
                * nested-interactive (the audit's G02). The mark is a pointer affordance only; the
                * keyboard closes a tab with Delete or Backspace (dockview's tablist), ⌘W and the ⌘K
                * "Close tab". A 24 px square (the audit's hit-target floor), shown on the active or
                * hovered tab only (it takes no width otherwise: the title keeps it).
                */}
              <span
                data-testid="dock-tab-close"
                aria-hidden="true"
                className={cn(
                  "size-6 shrink-0 cursor-default items-center justify-center rounded-md text-text-muted hover:bg-s3-fill hover:text-text",
                  shown ? "flex" : "hidden group-hover/tab:flex group-data-[state=open]/tab:flex",
                )}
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
