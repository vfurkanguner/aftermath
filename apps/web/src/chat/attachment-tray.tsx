import { FilmIcon, XIcon } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import type { AttachmentTray as Tray, TrayItem } from "./attachments";

function Chip({ item, onRemove }: { item: TrayItem; onRemove: () => void }) {
  return (
    <div
      data-testid="attachment-chip"
      data-state={item.state}
      className="relative flex max-w-[220px] items-center gap-2 rounded-lg border border-border bg-surface-2 p-1.5 pr-7 text-xs"
    >
      {item.kind === "image" && item.previewUrl !== "" ? (
        <img src={item.previewUrl} alt={item.name} className="size-10 shrink-0 rounded-md object-cover" />
      ) : (
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-surface text-text-muted">
          {item.kind === "video" ? <FilmIcon className="size-4" /> : null}
        </span>
      )}
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-text">{item.name}</span>
        {item.state === "uploading" ? (
          <span className="flex items-center gap-1 text-text-muted">
            <Spinner className="size-3" /> Uploading
          </span>
        ) : null}
        {item.state === "error" ? (
          <span data-testid="attachment-error" className="text-danger">
            {item.error}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        data-testid="attachment-remove"
        aria-label={`Remove ${item.name}`}
        onClick={onRemove}
        className="absolute right-1.5 top-1.5 rounded-full p-0.5 text-text-muted hover:text-text"
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}

export function AttachmentTray({ tray }: { tray: Tray }) {
  if (tray.items.length === 0 && tray.trayError === null) return null;
  return (
    <div data-testid="attachment-tray" className="flex flex-col gap-2 px-3 pt-3">
      {tray.items.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {tray.items.map((item) => (
            <Chip key={item.localId} item={item} onRemove={() => tray.remove(item.localId)} />
          ))}
        </div>
      ) : null}
      {tray.trayError !== null ? (
        <div data-testid="attachment-tray-error" className="text-xs text-danger">
          {tray.trayError}
        </div>
      ) : null}
    </div>
  );
}
