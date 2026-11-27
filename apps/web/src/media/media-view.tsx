import type { MediaGrant } from "@aftermath/contracts";
import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

const ZOOM_MAX = "90vw";
const ZOOM_MAX_H = "90vh";

export function MediaView({
  grant,
  src,
  alt,
  testId,
  pathAttr,
  onFailed,
}: {
  grant: MediaGrant;
  src: string;
  alt: string;
  testId: string;
  /** Agent-mentioned path, exposed as `data-path`. */
  pathAttr?: string;
  /** The bytes did not load; the owner re-grants or falls back to text. */
  onFailed?: () => void;
}) {
  const [zoomed, setZoomed] = useState(false);
  if (grant.kind === "video") {
    return (
      <video
        data-testid={testId}
        data-kind="video"
        data-path={pathAttr}
        src={src}
        controls
        onError={onFailed}
        preload="metadata"
        aria-label={alt}
        className="max-h-80 max-w-full rounded-md"
      />
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setZoomed(true)}
        className="block cursor-zoom-in rounded-md"
        aria-label={`Enlarge ${alt}`}
      >
        <img
          data-testid={testId}
          data-kind="image"
          data-path={pathAttr}
          src={src}
          alt={alt}
          onError={onFailed}
          className="max-h-80 max-w-full rounded-md object-contain"
        />
      </button>
      <Dialog open={zoomed} onOpenChange={setZoomed}>
        <DialogContent
          data-testid="media-zoom"
          className="w-auto max-w-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
        >
          <DialogTitle className="sr-only">{alt}</DialogTitle>
          <DialogDescription className="sr-only">Enlarged image</DialogDescription>
          <img
            src={src}
            alt={alt}
            style={{ maxWidth: ZOOM_MAX, maxHeight: ZOOM_MAX_H }}
            className="rounded-md object-contain"
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
