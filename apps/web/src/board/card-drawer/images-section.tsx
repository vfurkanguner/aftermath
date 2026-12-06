import { type AttachmentRef, CARD_IMAGES_MAX } from "@aftermath/contracts";
import { ImageIcon, ImagePlus, X } from "lucide-react";
import { type ChangeEvent, memo, type RefObject } from "react";
import { IMAGE_ACCEPT } from "@/chat/attachments";
import { useMediaGrant } from "@/media/grants";
import { DrawerSection } from "./drawer-section";

export interface ImagesSectionProps {
  readonly images: readonly AttachmentRef[];
  /** Files being uploaded now. */
  readonly uploading: number;
  /** How many more the card can take. */
  readonly room: number;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly fileRef: RefObject<HTMLInputElement | null>;
  readonly onFiles: (e: ChangeEvent<HTMLInputElement>) => void;
  readonly onRemove: (attachmentId: string) => void;
}

const TILE = "size-20 shrink-0 rounded-md border";

export interface ThumbnailProps {
  readonly image: AttachmentRef;
  readonly onRemove: (id: string) => void;
  readonly disabled: boolean;
}

export const Thumbnail = memo(function Thumbnail({ image, onRemove, disabled }: ThumbnailProps) {
  const grant = useMediaGrant({ kind: "attachment", attachmentId: image.id });
  return (
    <div data-testid="drawer-image" data-attachment-id={image.id} className="group relative size-20 shrink-0">
      {grant.state === "ready" ? (
        <img
          src={grant.src}
          alt={image.name}
          data-testid="drawer-image-img"
          className={`${TILE} border-border object-cover`}
        />
      ) : (
        <div
          className={`${TILE} flex items-center justify-center border-border bg-surface-2 text-[11px] text-text-muted`}
        >
          {grant.state === "loading" ? "" : "Unavailable"}
        </div>
      )}
      <button
        type="button"
        data-testid="drawer-image-remove"
        aria-label={`Remove ${image.name}`}
        disabled={disabled}
        onClick={() => onRemove(image.id)}
        className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-surface text-text-muted hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </div>
  );
});

/** The card's images: thumbnails, then an "Add image" tile while there is room. */
export function ImagesSection({
  images,
  uploading,
  room,
  disabled,
  error,
  fileRef,
  onFiles,
  onRemove,
}: ImagesSectionProps) {
  return (
    <DrawerSection
      icon={ImageIcon}
      title="Images"
      hint={images.length > 0 ? `${images.length} of ${CARD_IMAGES_MAX}` : undefined}
      data-testid="drawer-images"
    >
      <div className="flex flex-wrap gap-2">
        {images.map((image) => (
          <Thumbnail key={image.id} image={image} onRemove={onRemove} disabled={disabled} />
        ))}
        {uploading > 0 ? (
          <div
            className={`${TILE} flex items-center justify-center border-dashed border-border text-[11px] text-text-muted`}
          >
            Uploading…
          </div>
        ) : null}
        <button
          type="button"
          data-testid="drawer-add-image"
          disabled={room <= 0}
          onClick={() => fileRef.current?.click()}
          className={`${TILE} flex flex-col items-center justify-center gap-1 border-dashed border-border text-[11px] text-text-muted hover:border-text-muted hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50`}
        >
          <ImagePlus className="size-4" aria-hidden="true" />
          Add image
        </button>
        <input
          ref={fileRef}
          data-testid="drawer-image-input"
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          hidden
          onChange={onFiles}
        />
      </div>
      {error !== null ? (
        <p data-testid="drawer-images-error" role="alert" className="text-[12px] text-danger">
          {error}
        </p>
      ) : null}
    </DrawerSection>
  );
}
