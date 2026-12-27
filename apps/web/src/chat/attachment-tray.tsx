import { type MediaKind, mediaKindOf } from "@aftermath/contracts";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { AttachmentTray as Tray, TrayItem } from "./attachments";
import { tagKindOf } from "./attachment-tags";
import { Icon } from "@/components/ui/icon";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { riseIn } from "@/motion/small-motion";
import { fileIconOf, formatBytes } from "./attachment-kind";
import { MediaThumb, StoredThumb } from "./attachment-thumb";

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
      className="max-h-48 overflow-hidden whitespace-pre-wrap break-words font-mono text-ui-xs leading-4 text-text-muted"
    >
      {text ?? ""}
    </pre>
  );
}

/** What the chip draws of an item: an image or a video, by its file's own type, else by its kind. */
const mediaOf = (item: TrayItem): MediaKind | null =>
  mediaKindOf(item.file?.type ?? "") ?? (item.kind === "image" || item.kind === "video" ? item.kind : null);

function Chip({ item, asks, onRemove, onAllow }: { item: TrayItem; asks: boolean; onRemove: () => void; onAllow: () => void }) {
  const failed = item.state === "error";
  const icon = fileIconOf(item.kind, item.name);
  const media = failed || asks ? null : mediaOf(item);
  const glyph = (
    <span data-testid="attachment-icon" data-icon={icon} className={cn("shrink-0", failed ? "text-danger" : asks ? "text-status-warning" : "text-text-muted")}>
      <Icon name={failed ? "error" : asks ? "warning" : icon} size="sm" weight={asks && !failed ? "fill" : "regular"} aria-hidden="true" />
    </span>
  );
  const thumb = { name: item.name, testId: "attachment-thumb", className: "-ml-1 size-9 rounded-md", fallback: glyph };
  const detail =
    item.state === "uploading" ? (
      <span className="flex items-center gap-1">
        <Spinner className="size-3" /> Uploading
      </span>
    ) : failed ? (
      <span data-testid="attachment-error" className="text-danger">
        {item.error}
      </span>
    ) : asks ? (
      <span data-testid="attachment-secret" className="text-status-warning">
        Looks like a secret
      </span>
    ) : item.size > 0 ? (
      <span data-testid="attachment-size">{formatBytes(item.size)}</span>
    ) : null;
  const chip = (
    <div
      data-testid="attachment-chip"
      data-state={item.state}
      data-tag={item.tag}
      data-kind={item.kind ?? "file"}
      data-preview={item.previewUrl === "" ? undefined : item.previewUrl}
      data-secret={asks ? "true" : undefined}
      className={cn(
        "flex h-12 max-w-full items-center gap-2.5 rounded-xl border bg-surface-2 pr-2 pl-3",
        failed ? "border-danger" : asks ? "border-status-warning" : "border-transparent",
      )}
    >
      {media !== null && item.previewUrl !== "" ? (
        <MediaThumb kind={media} src={item.previewUrl} {...thumb} />
      ) : media !== null && item.attachmentId !== null ? (
        <StoredThumb kind={media} attachmentId={item.attachmentId} {...thumb} />
      ) : (
        glyph
      )}
      <span className="flex min-w-0 flex-col items-start">
        <span className="max-w-60 truncate text-ui-base font-medium text-text" title={item.name}>
          {item.name}
        </span>
        <span className="flex max-w-full items-center gap-1.5 text-ui-sm text-text-muted">
          <AttachmentTag tag={item.tag} />
          {detail}
        </span>
      </span>
      {asks ? (
        <Button type="button" variant="quiet" size="sm" data-testid="attachment-send-anyway" onClick={onAllow}>
          Send anyway
        </Button>
      ) : null}
      <Button type="button" variant="ghost" size="icon-sm" data-testid="attachment-remove" aria-label={`Remove ${item.name}`} onClick={onRemove} className="shrink-0 text-text-muted hover:text-text">
        <Icon name="close" size="sm" />
      </Button>
    </div>
  );
  // On hover: the picture, or a text file's first lines, both from the local file (no round trip).
  const preview =
    item.previewUrl !== "" && mediaOf(item) === "image" ? (
      <img src={item.previewUrl} alt={item.name} className="max-h-60 w-full rounded-md object-contain" />
    ) : item.previewUrl !== "" ? (
      <video src={item.previewUrl} aria-label={item.name} controls muted preload="metadata" className="max-h-60 w-full rounded-md" />
    ) : item.kind === "text" && item.file !== null ? (
      <TextPreview file={item.file} />
    ) : null;
  if (preview === null) return chip;
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{chip}</HoverCardTrigger>
      <HoverCardContent align="start" className="w-96 rounded-xl border border-border bg-surface-2 p-3 text-text shadow-lg">
        {preview}
      </HoverCardContent>
    </HoverCard>
  );
}

/** `onRemove` is the composer's: a chip's removal also takes its tag out of the text. */
export function AttachmentTray({
  tray,
  asking,
  onRemove,
  onAllow,
  notice = null,
}: {
  tray: Tray;
  /** The files that look like they hold a secret and were not allowed yet. */
  asking: ReadonlyArray<TrayItem>;
  onRemove: (item: TrayItem) => void;
  onAllow: (item: TrayItem) => void;
  /** A warning the send raised about the tray's files (a secret), shown until it changes. */
  notice?: string | null;
}) {
  // A file added in front of the owner rises in; the ones a thread opens with stand there.
  const chips = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set(tray.items.map((item) => item.localId)));
  useLayoutEffect(() => {
    const before = seen.current;
    seen.current = new Set(tray.items.map((item) => item.localId));
    tray.items.forEach((item, i) => {
      if (!before.has(item.localId)) riseIn(chips.current?.children[i]);
    });
  }, [tray.items]);
  if (tray.items.length === 0 && tray.trayError === null) return null;
  return (
    <div data-testid="attachment-tray" className="mb-2.5 flex flex-col gap-2">
      {tray.items.length > 0 ? (
        <div ref={chips} className="flex flex-wrap gap-2">
          {tray.items.map((item) => (
            <Chip key={item.localId} item={item} asks={asking.includes(item)} onRemove={() => onRemove(item)} onAllow={() => onAllow(item)} />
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
