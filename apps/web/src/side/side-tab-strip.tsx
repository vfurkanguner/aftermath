import { PlusIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { SIDE_TABPANEL_ID } from "./ids";
import { kindOf, tabTitle } from "./side-kinds";
import { activateTab, closeTab, openNewTab, useSideTabs } from "./side-tabs-store";

/* The column's tab strip: a `tablist` of the chat's tabs (title and close) and the "+" that opens a New tab page. */

/** Arrow/Home/End on a tab move the selection (a roving tablist). */
const KEY_TARGET: Record<string, (i: number, n: number) => number> = {
  ArrowRight: (i, n) => (i + 1) % n,
  ArrowLeft: (i, n) => (i - 1 + n) % n,
  Home: () => 0,
  End: (_i, n) => n - 1,
};

export function SideTabStrip({ chatKey }: { chatKey: string }) {
  const { tabs, activeId } = useSideTabs(chatKey);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
      <div
        role="tablist"
        aria-label="Side panel tabs"
        className="flex items-center gap-0.5"
        onKeyDown={(e) => {
          // Only on a tab itself: the keys on a tab's close button move nothing.
          if ((e.target as HTMLElement).getAttribute("role") !== "tab") return;
          const move = KEY_TARGET[e.key];
          const index = tabs.findIndex((t) => t.id === activeId);
          if (move === undefined || index < 0) return;
          e.preventDefault();
          const next = tabs[move(index, tabs.length)];
          if (next === undefined) return;
          activateTab(chatKey, next.id);
          e.currentTarget
            .querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(next.id)}"]`)
            ?.focus();
        }}
      >
        {tabs.map((tab) => {
          const selected = tab.id === activeId;
          const Icon = kindOf(tab.kind)?.icon;
          return (
            <div
              key={tab.id}
              className={cn(
                "group flex h-6 shrink-0 items-center rounded-md text-xs",
                selected ? "bg-bg text-text" : "text-text-muted hover:text-text",
              )}
            >
              <button
                type="button"
                role="tab"
                data-testid="side-tab"
                data-tab-id={tab.id}
                data-kind={tab.kind}
                aria-selected={selected}
                aria-controls={SIDE_TABPANEL_ID}
                tabIndex={selected ? 0 : -1}
                onClick={() => activateTab(chatKey, tab.id)}
                className="flex h-full items-center gap-1 rounded-md pr-0.5 pl-2 outline-none focus-visible:ring-1 focus-visible:ring-border"
              >
                {Icon === undefined ? null : <Icon className="size-3.5" aria-hidden />}
                <span>{tabTitle(tab.kind)}</span>
              </button>
              <button
                type="button"
                data-testid="side-tab-close"
                aria-label={`Close ${tabTitle(tab.kind)}`}
                onClick={() => closeTab(chatKey, tab.id)}
                className="mr-1 flex size-4 items-center justify-center rounded-sm text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-border"
              >
                <XIcon className="size-3" aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        data-testid="side-new-tab"
        aria-label="New tab"
        onClick={() => openNewTab(chatKey)}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-border"
      >
        <PlusIcon className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}
