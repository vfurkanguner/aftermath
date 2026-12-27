import type { MediaKind, MediaSource } from "@aftermath/contracts";
import { type ReactNode, useMemo, useState } from "react";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { cn } from "@/lib/utils";

/** Past the very start, which is often black. */
const FIRST_FRAME = "#t=0.1";

/** An image, or a video's first frame, small and square; `fallback` where it can't be drawn. */
export function MediaThumb({
  kind,
  src,
  name,
  testId,
  className,
  fallback,
  onFailed,
}: {
  kind: MediaKind;
  src: string;
  name: string;
  testId: string;
  className?: string;
  fallback: ReactNode;
  onFailed?: () => void;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src) return fallback;
  const shared = {
    "data-testid": testId,
    "data-kind": kind,
    title: name,
    className: cn("shrink-0 object-cover ring-1 ring-inset ring-border", className),
    onError: () => {
      setFailed(src);
      onFailed?.();
    },
  };
  return kind === "image" ? <img src={src} alt={name} {...shared} /> : <video src={`${src}${FIRST_FRAME}`} aria-label={name} muted playsInline preload="metadata" {...shared} />;
}

/** The same for an attachment the server holds (queued, or taken back into the composer). */
export function StoredThumb({ attachmentId, ...thumb }: { attachmentId: string; kind: MediaKind; name: string; testId: string; className?: string; fallback: ReactNode }) {
  const source = useMemo((): MediaSource => ({ kind: "attachment", attachmentId }), [attachmentId]);
  const grant = useMediaGrant(source);
  return grant.state === "ready" ? <MediaThumb {...thumb} src={grant.src} onFailed={() => mediaLoadFailed(source, grant.src)} /> : thumb.fallback;
}
