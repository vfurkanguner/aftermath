import { useOverlayRoot } from "@/components/ui/overlay-root";
import { PaperclipIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const FILES_DRAG_TYPE = "Files";
const hasFiles = (e: DragEvent): boolean => (e.dataTransfer?.types ?? []).includes(FILES_DRAG_TYPE);

/**
 * Files dragged into a chat: the moment they enter the chat's panel, the whole window blurs
 * behind one drop target, and a drop anywhere on it attaches the files to this chat's message.
 * The overlay then owns every drag event until the drop, an Escape, or the drag leaving the
 * window, so there is no flicker as the pointer crosses child elements.
 *
 * `zone` is the element whose entry starts it (the chat's panel, else the composer itself).
 */
export function ChatDropOverlay({
  zone,
  onFiles,
  disabled = false,
}: {
  zone: HTMLElement | null;
  onFiles: (files: File[]) => void;
  disabled?: boolean;
}) {
  const [active, setActive] = useState(false);
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;
  const container = useOverlayRoot();

  useEffect(() => {
    if (zone === null || disabled) return;
    const onEnter = (e: DragEvent) => {
      if (hasFiles(e)) setActive(true);
    };
    zone.addEventListener("dragenter", onEnter);
    return () => zone.removeEventListener("dragenter", onEnter);
  }, [zone, disabled]);

  // A drop or a cancelled drag anywhere ends it, wherever the pointer was. Listened for always
  // (a drop can land in the same task as the dragenter, before the overlay has rendered) and in
  // the capture phase (the composer's own file drop stops propagation, so a bubbling listener on
  // the window never hears it): otherwise the overlay could stay up over a drop already taken.
  useEffect(() => {
    const close = () => setActive(false);
    window.addEventListener("drop", close, true);
    window.addEventListener("dragend", close, true);
    return () => {
      window.removeEventListener("drop", close, true);
      window.removeEventListener("dragend", close, true);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActive(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  // The drop itself is taken by a native listener, not React's onDrop. In a drag the browser
  // dispatches (from Finder), the window's capture listener above runs first with an empty JS
  // stack, so React commits the close and unmounts the overlay before its root listener sees the
  // drop: an onDrop would never run. A listener on the element itself still fires.
  // No cleanup: React detaches refs in that same mid-drop commit, which would remove the listener
  // before the drop reaches it. One stable function instead, so a second attach (StrictMode) is
  // a no-op for addEventListener; the element and its listener go away together.
  const onDrop = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setActive(false);
    onFilesRef.current([...(e.dataTransfer?.files ?? [])]);
  }, []);
  const takeDrop = useCallback((el: HTMLDivElement | null) => el?.addEventListener("drop", onDrop), [onDrop]);

  if (!active) return null;
  return createPortal(
    <div
      ref={takeDrop}
      data-testid="chat-drop-overlay"
      className="fixed inset-0 z-[100] flex bg-bg/55 p-4 backdrop-blur-md backdrop-saturate-150 motion-safe:animate-[am-fade-in_var(--motion-fast)_var(--motion-easing)]"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        // Only leaving the window itself closes it; crossing the overlay's own children does not.
        if (e.relatedTarget === null) setActive(false);
      }}
    >
      <div className="pointer-events-none flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border-2 border-text-muted/40 border-dashed">
        <div className="flex size-12 items-center justify-center rounded-full bg-surface-2 text-text">
          <PaperclipIcon className="size-5" aria-hidden />
        </div>
        <p className="font-medium text-lg text-text">Drop to attach</p>
        <p className="text-sm text-text-muted">Images and files are added to this chat's message.</p>
      </div>
    </div>,
    container ?? document.body,
  );
}
