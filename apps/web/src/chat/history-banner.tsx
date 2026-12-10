import { Icon } from "@/components/ui/icon";

/**
 * Above the composer's input while ↑/↓ walks the prompt history (`prompt-history`): which sent
 * prompt is shown, 1 being the newest. It goes when the walk ends (an edit, a send, ↓ back to the
 * draft). The position is announced politely so a screen reader hears where the walk is.
 */
export function HistoryBanner({ position, total }: { position: number; total: number }) {
  return (
    <div
      data-testid="composer-history-banner"
      className="flex w-full items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-text-muted"
    >
      <Icon name="history" size="sm" aria-hidden="true" className="shrink-0" />
      <span role="status">
        Prompt history{" "}
        <span data-testid="composer-history-position" className="font-mono tabular-nums text-text">
          {position}/{total}
        </span>
      </span>
      <span aria-hidden="true" className="ml-auto whitespace-nowrap">
        ↑ older · ↓ newer
      </span>
    </div>
  );
}
