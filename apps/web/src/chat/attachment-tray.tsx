import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { AttachmentTray as Tray, TrayItem } from "./attachments";
import { tagKindOf } from "./attachment-tags";
import { Icon } from "@/components/ui/icon";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useEffect, useState } from "react";
import { fileIconOf, formatBytes } from "./attachment-kind";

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

/** How much of a local text file the hover preview reads. */
const LOCAL_PREVIEW_BYTES = 4096;

/** A text file's first lines, read from the local file on first hover; nothing for other kinds. */
function TextPreview({ file }: { file: File }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void file
      .slice(0, LOCAL_PREVIEW_BYTES)
      .text()
      .then((t) => live && setText(t), () => live && setText(""));
    return () => {
      live = false;
    };
  }, [file]);
  return (
    <pre
      data-testid="attachment-preview"
      className="max-h-48 overflow-hidden whitespace-pre-wrap break-words font-mono text-[11px] leading-4 text-text-muted"
    >
      {text ?? ""}
    </pre>
  );
}

function Chip({ item, onRemove }: { item: TrayItem; onRemove: () => void }) {
  const warned = item.state === "ready" && item.secrets.length > 0;
  const thumb =
    item.kind === "image" && item.previewUrl !== "" ? (
      <img src={item.previewUrl} alt={item.name} className="size-10 shrink-0 rounded-md object-cover" />
    ) : (
      <span
        data-testid="attachment-icon"
        data-icon={fileIconOf(item.kind, item.name)}
        className="flex size-10 shrink-0 items-center justify-center rounded-md bg-surface text-text-muted"
      >
        <Icon name={fileIconOf(item.kind, item.name)} />
      </span>
    );
  const chip = (
    <div
      data-testid="attachment-chip"
      data-state={item.state}
      data-tag={item.tag}
      data-kind={item.kind ?? "file"}
      data-secret={warned ? "true" : undefined}
      className="relative flex max-w-[240px] items-center gap-2 rounded-lg border border-border bg-surface-2 p-1.5 pr-7 text-xs"
    >
      {thumb}
      <span className="flex min-w-0 flex-col items-start gap-0.5">
        <AttachmentTag tag={item.tag} />
        <span className="max-w-full truncate text-text" title={item.name}>
          {item.name}
        </span>
        {item.state === "uploading" ? (
          <span className="flex items-center gap-1 text-text-muted">
            <Spinner className="size-3" /> Uploading
          </span>
        ) : item.size > 0 && item.state !== "error" ? (
          <span data-testid="attachment-size" className="text-text-muted">
            {formatBytes(item.size)}
          </span>
        ) : null}
        {warned ? (
          <span data-testid="attachment-secret" className="flex items-center gap-1 text-status-warning">
            <Icon name="warning" size="sm" aria-hidden="true" /> Looks like a secret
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
        <Icon name="close" size="sm" />
      </button>
    </div>
  );
  // A text file shows its first lines on hover: read from the local file, so it costs no round trip.
  if (item.kind !== "text" || item.file === null) return chip;
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{chip}</HoverCardTrigger>
      <HoverCardContent align="start" className="w-96 rounded-xl border border-border bg-surface-2 p-3 text-text shadow-lg">
        <TextPreview file={item.file} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** `onRemove` is the composer's: a chip's removal also takes its tag out of the text. */
export function AttachmentTray({
  tray,
  onRemove,
  notice = null,
}: {
  tray: Tray;
  onRemove: (item: TrayItem) => void;
  /** A warning the send raised about the tray's files (a secret), shown until it changes. */
  notice?: string | null;
}) {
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
      {notice !== null ? (
        <div data-testid="attachment-secret-notice" role="alert" className="flex items-start gap-1.5 text-xs text-status-warning">
          <Icon name="warning" size="sm" className="mt-px shrink-0" aria-hidden="true" />
          <span>{notice}</span>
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
