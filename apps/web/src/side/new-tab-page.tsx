import { Icon } from "@/components/ui/icon";
import type { ActiveChat } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { useBrowserTabRoom } from "./browser/browser-store";
import { disabledNoteOf, SIDE_KINDS, type SideKindId } from "./side-kinds";

/* The launcher a new tab starts as (and an empty set shows): the "Open" grid, one card per registered kind. */

export const NEW_TAB_HEADING = "Open";

export function NewTabPage({
  chat,
  onChoose,
}: {
  chat: ActiveChat;
  onChoose: (kind: Exclude<SideKindId, "new">) => void;
}) {
  // The Browser card's `enabled` reads the chat's browser tabs and the cap outside React: this
  // re-renders the grid when either changes (a tab closed elsewhere, the cap raised in Settings).
  useBrowserTabRoom(chat.key);
  return (
    <div data-testid="side-new-tab-page" className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      <h2 className="text-sm font-medium text-text">{NEW_TAB_HEADING}</h2>
      <div className="grid grid-cols-2 gap-2">
        {SIDE_KINDS.map((kind) => {
          const enabled = kind.enabled(chat);
          const note = enabled ? undefined : disabledNoteOf(kind, chat);
          const glyph = kind.icon;
          return (
            <button
              key={kind.id}
              type="button"
              data-testid="side-kind-card"
              data-kind={kind.id}
              aria-disabled={!enabled}
              onClick={() => {
                if (enabled) onChoose(kind.id);
              }}
              className={cn(
                "flex flex-col items-start gap-1 rounded-md border border-border bg-sidebar p-3 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-border",
                enabled ? "text-text hover:bg-bg" : "cursor-not-allowed text-text-muted opacity-70",
              )}
            >
              <Icon name={glyph} aria-hidden />
              <span className="text-sm">{kind.title}</span>
              {note !== undefined ? (
                <span data-testid="side-kind-note" className="text-text-muted">{note}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
