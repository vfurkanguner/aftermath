import { FilmIcon, XIcon } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { AttachmentTray as Tray, TrayItem } from "./attachments";
import { tagKindOf } from "./attachment-tags";

/**
 * A tag (`[Image #1]`) as a small inline chip: on a tray chip, in the `@` menu, and in a sent
 * message, where it stands for the attachment the text means. The text stays the tag itself, so
 * copying a sent message copies what the agent read.
 */
export function AttachmentTag({ tag, className }: { tag: string; className?: string }) {
  const kind = tagKindOf(tag);
  return (
    <span
      data-testid="attachment-tag"
      data-tag-kind={kind}
      className={cn(
        "inline-block shrink-0 whitespace-nowrap rounded-[4px] border border-transparent px-1 align-baseline text-[11px] font-medium leading-4",
        kind === "image" ? "bg-tag-image-bg text-tag-image-fg" : "bg-tag-file-bg text-tag-file-fg",
        className,
      )}
    >
      {tag}
    </span>
  );
}

function Chip({ item, onRemove }: { item: TrayItem; onRemove: () => void }) {
  return (
    <div
      data-testid="attachment-chip"
      data-state={item.state}
      data-tag={item.tag}
      className="relative flex max-w-[220px] items-center gap-2 rounded-lg border border-border bg-surface-2 p-1.5 pr-7 text-xs"
    >
      {item.kind === "image" && item.previewUrl !== "" ? (
        <img src={item.previewUrl} alt={item.name} className="size-10 shrink-0 rounded-md object-cover" />
      ) : (
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-surface text-text-muted">
          {item.kind === "video" ? <FilmIcon className="size-4" /> : null}
        </span>
      )}
      <span className="flex min-w-0 flex-col items-start gap-0.5">
        <AttachmentTag tag={item.tag} />
        <span className="max-w-full truncate text-text">{item.name}</span>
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

/** `onRemove` is the composer's: a chip's removal also takes its tag out of the text. */
export function AttachmentTray({ tray, onRemove }: { tray: Tray; onRemove: (item: TrayItem) => void }) {
  if (tray.items.length === 0 && tray.trayError === null) return null;
  return (
    <div data-testid="attachment-tray" className="flex flex-col gap-2 px-3 pt-3">
      {tray.items.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {tray.items.map((item) => (
            <Chip key={item.localId} item={item} onRemove={() => onRemove(item)} />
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
