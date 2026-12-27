import { useEffect, useLayoutEffect, useRef } from "react";
import { motionAllowed } from "@/motion/reduced";
import { MOTION_BASE_MS, MOTION_EASING } from "@/motion/tokens";
import type { ActiveChat } from "@/dock/dock-store";
import { getThreadMeta } from "@/data/store";
import { kindIcon } from "@/artifacts/gallery-view";
import { cn } from "@/lib/utils";
import { artifactTitle, artifactKindOf, useArtifactsVersion } from "@/data/artifacts";
import { browserStateOf, browserTabTitle, useBrowserStatesVersion } from "./browser/browser-store";
import { SIDE_TABPANEL_ID, sideTabElementId } from "./ids";
import { refocusColumn } from "./side-keys";
import { kindOf, tabTitle } from "./side-kinds";
import { closePanelTab, keyOfTab, openNewTab, showPanelTab, type SideTab, usePanelTabs } from "./side-tabs-store";
import { Icon } from "@/components/ui/icon";

/*
 * The column's tab strip: a `tablist` of every open tab and the "+" that opens a New tab page.
 * The tablist holds tabs only (final review I4): each tab's close button is a sibling outside it,
 * laid over the tab's right end. Both rows are subgrids of one grid with a column per tab, so a
 * close lines up with its tab at any title width without measuring. Delete or Backspace on a
 * focused tab closes it (the keyboard's close; the buttons are for the mouse and stay out of the
 * tab order).
 */

/** Arrow/Home/End on a tab move the selection (a roving tablist). */
const KEY_TARGET: Record<string, (i: number, n: number) => number> = {
  ArrowRight: (i, n) => (i + 1) % n,
  ArrowLeft: (i, n) => (i - 1 + n) % n,
  Home: () => 0,
  End: (_i, n) => n - 1,
};
/** The keys that close the focused tab. */
const CLOSE_KEYS = new Set(["Delete", "Backspace"]);
const CLOSE_KEY_SHORTCUT = "Delete";

/** A page's, a thread's or an artifact's title is cut in the strip. */
const isCut = (tab: SideTab): boolean => tab.kind === "browser" || tab.kind === "thread" || tab.artifactId !== undefined;
/** The most such a title takes. */
const LONG_TITLE_CLASS = "max-w-36 truncate";

/** `chat`: the one in front, which the "+" opens a tab for; with none there is no "+". */
export function SideTabStrip({ chat }: { chat: ActiveChat | null }) {
  const { tabs, activeId } = usePanelTabs();
  // The shown tab may be past the strip's end, and a New tab grows as it becomes its tool: bring it into sight.
  const activeKind = tabs.find((t) => t.id === activeId)?.kind;
  useEffect(() => {
    if (activeId !== null) document.getElementById(sideTabElementId(activeId))?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, activeKind]);
  // The selected tab's fill slides over from the tab it leaves, behind the titles of both.
  const fill = useRef<HTMLSpanElement>(null);
  const filled = useRef(activeId);
  useLayoutEffect(() => {
    const from = filled.current === null || filled.current === activeId ? null : document.getElementById(sideTabElementId(filled.current));
    filled.current = activeId;
    const to = fill.current?.parentElement;
    if (from === null || to == null || !motionAllowed()) return;
    fill.current?.animate(
      [
        { left: `${from.offsetLeft - to.offsetLeft}px`, width: `${from.offsetWidth}px` },
        { left: "0px", width: `${to.offsetWidth}px` },
      ],
      { duration: MOTION_BASE_MS, easing: MOTION_EASING },
    );
  }, [activeId]);
  // A browser tab shows its page's title and icon: re-render as they change.
  useBrowserStatesVersion();
  // An Artifacts tab shows its artifact's title, and a design's icon.
  useArtifactsVersion();
  const titleOf = (tab: SideTab): string => {
    if (tab.kind === "browser") return browserTabTitle(browserStateOf(keyOfTab(tab.id) ?? "", tab.id), tabTitle(tab.kind));
    return (tab.artifactId === undefined ? null : artifactTitle(tab.artifactId)) ?? tab.title ?? tabTitle(tab.kind);
  };
  /** On hover: the whole title, and the thread the tab belongs to. */
  const hintOf = (tab: SideTab): string | undefined => {
    const key = tab.kind === "new" ? null : keyOfTab(tab.id);
    const thread = key === null ? "" : (getThreadMeta(key)?.title.trim() ?? "");
    return thread !== "" ? `${titleOf(tab)} · ${thread}` : isCut(tab) ? titleOf(tab) : undefined;
  };
  const close = (tabId: string): void => {
    closePanelTab(tabId);
    // The closed tab took its focused control with it: keep the keyboard in the column.
    refocusColumn();
  };
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      {tabs.length === 0 ? null : (
        // More tabs than room scroll, with no bar: the strip is as tall as its tabs, so a bar lay over them
        // and took their clicks. A plain mouse wheel scrolls sideways; the "+" stays in sight beside them.
        <div
          data-testid="side-tab-scroller"
          className="min-w-0 overflow-x-auto [scrollbar-width:none]"
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          <div
            className="grid w-max items-center gap-x-0.5"
            style={{ gridTemplateColumns: `repeat(${tabs.length}, auto)` }}
          >
            <div
              role="tablist"
              aria-label="Side panel tabs"
              className="isolate col-span-full row-start-1 grid grid-cols-subgrid items-center"
              onKeyDown={(e) => {
                const target = e.target as HTMLElement;
                if (target.getAttribute("role") !== "tab") return;
                const focusedId = target.dataset.tabId;
                if (CLOSE_KEYS.has(e.key) && focusedId !== undefined) {
                  e.preventDefault();
                  close(focusedId);
                  return;
                }
                const move = KEY_TARGET[e.key];
                const index = tabs.findIndex((t) => t.id === activeId);
                if (move === undefined || index < 0) return;
                e.preventDefault();
                const next = tabs[move(index, tabs.length)];
                if (next === undefined) return;
                showPanelTab(next.id);
                document.getElementById(sideTabElementId(next.id))?.focus();
              }}
            >
              {tabs.map((tab) => {
                const selected = tab.id === activeId;
                const glyph = tab.artifactId !== undefined ? kindIcon(artifactKindOf(tab.artifactId)) : kindOf(tab.kind)?.icon;
                const Badge = kindOf(tab.kind)?.Badge;
                const chatKey = keyOfTab(tab.id) ?? "";
                const favicon = tab.kind === "browser" ? (browserStateOf(chatKey, tab.id)?.favicon ?? null) : null;
                const title = titleOf(tab);
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    id={sideTabElementId(tab.id)}
                    data-testid="side-tab"
                    data-tab-id={tab.id}
                    data-kind={tab.kind}
                    aria-selected={selected}
                    aria-controls={SIDE_TABPANEL_ID}
                    aria-keyshortcuts={CLOSE_KEY_SHORTCUT}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => showPanelTab(tab.id)}
                    className={cn(
                      // The right padding is the close button's room: its 24 px hit target (WCAG 2.5.8).
                      "relative flex h-7 items-center gap-2 rounded-md pr-6 pl-2.5 text-ui-base outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-border",
                      selected ? "text-text" : "text-text-muted hover:text-text",
                    )}
                  >
                    {selected ? <span ref={fill} aria-hidden="true" className="absolute inset-y-0 left-0 -z-10 w-full rounded-md bg-bg" /> : null}
                    {favicon !== null ? (
                      <img data-testid="side-tab-favicon" src={favicon} alt="" aria-hidden className="size-3.5 shrink-0 rounded-sm object-contain" />
                    ) : glyph === undefined ? null : (
                      <Icon name={glyph} size="sm" aria-hidden />
                    )}
                    <span data-testid="side-tab-title" title={hintOf(tab)} className={isCut(tab) ? LONG_TITLE_CLASS : undefined}>
                      {title}
                    </span>
                    {Badge === undefined ? null : <Badge chatKey={chatKey} />}
                  </button>
                );
              })}
            </div>
            {/* `relative`: over the tabs, which are a layer of their own for the fill behind their titles. */}
            <div className="pointer-events-none relative col-span-full row-start-1 grid grid-cols-subgrid items-center">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid="side-tab-close"
                  data-tab-id={tab.id}
                  aria-label={`Close ${titleOf(tab)}`}
                  tabIndex={-1}
                  onClick={() => close(tab.id)}
                  className="pointer-events-auto flex size-6 items-center justify-center justify-self-end rounded-md text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-border"
                >
                  <Icon name="close" className="size-3" aria-hidden />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {chat === null ? null : (
        <button
          type="button"
          data-testid="side-new-tab"
          aria-label="New tab"
          onClick={() => openNewTab(chat.key)}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-border"
        >
          <Icon name="add" size="sm" aria-hidden />
        </button>
      )}
    </div>
  );
}
