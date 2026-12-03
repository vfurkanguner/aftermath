import { useOverlayRoot } from "@/components/ui/overlay-root";
import { PaperclipIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

const FILES_DRAG_TYPE = "Files";
const hasFiles = (e: DragEvent): boolean => (e.dataTransfer?.types ?? []).includes(FILES_DRAG_TYPE);
/** The drop target's inset inside its chat's panel. */
const TARGET_INSET_PX = 8;

/**
 * Every chat that takes file drops, by registration order: its zone (the chat's panel, else its
 * composer) and where its files go. Several chats can be open side by side (dock groups, other
 * panels); one drag is shared by all of them, and the drop goes to the chat under the pointer.
 */
interface Zone {
  readonly el: HTMLElement;
  readonly take: (files: File[]) => void;
}
const zones = new Map<number, Zone>();
let nextZoneId = 1;

/** The one drag in progress: whether the overlay is up, and which chat would take a drop now. */
interface DragState {
  readonly active: boolean;
  readonly target: number | null;
}
let drag: DragState = { active: false, target: null };
const listeners = new Set<() => void>();
const setDrag = (next: DragState): void => {
  if (next.active === drag.active && next.target === drag.target) return;
  drag = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = (): DragState => drag;
/** Bumped on every (un)registration, so the next chat takes over drawing when the host goes. */
let zonesVersion = 0;
const zonesSnapshot = (): number => zonesVersion;
const zonesChanged = (): void => {
  zonesVersion += 1;
  for (const l of listeners) l();
};

/** The chat whose zone holds the point, if any (a hidden panel has an empty box and never does). */
const zoneAt = (x: number, y: number): number | null => {
  for (const [id, z] of zones) {
    const r = z.el.getBoundingClientRect();
    if (r.width > 0 && x >= r.left && x < r.right && y >= r.top && y < r.bottom) return id;
  }
  return null;
};

/**
 * Files dragged into a chat: the moment they enter a chat's panel, the whole window blurs behind
 * one overlay, and the drop target (outlined) follows the pointer from chat to chat. A drop
 * attaches the files to the message of the chat under the pointer; over no chat (the sidebar) it
 * attaches nothing. The overlay then owns every drag event until the drop, an Escape, or the drag
 * leaving the window, so there is no flicker as the pointer crosses child elements.
 *
 * Every chat registers its `zone` (the element whose entry starts the drag: the chat's panel, else
 * the composer itself); the first registered one draws the shared overlay.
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
  const [id] = useState(() => nextZoneId++);
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;
  const container = useOverlayRoot();
  const state = useSyncExternalStore(subscribe, snapshot);
  // Re-read on registration changes, so a new host takes over when the old one unmounts.
  useSyncExternalStore(subscribe, zonesSnapshot);

  useEffect(() => {
    if (zone === null || disabled) return;
    zones.set(id, { el: zone, take: (files) => onFilesRef.current(files) });
    zonesChanged();
    const onEnter = (e: DragEvent) => {
      if (hasFiles(e)) setDrag({ active: true, target: id });
    };
    zone.addEventListener("dragenter", onEnter);
    return () => {
      zone.removeEventListener("dragenter", onEnter);
      zones.delete(id);
      if (drag.target === id) setDrag({ active: drag.active, target: null });
      zonesChanged();
    };
  }, [zone, disabled, id]);

  // A drop or a cancelled drag anywhere ends it, wherever the pointer was. Listened for always
  // (a drop can land in the same task as the dragenter, before the overlay has rendered) and in
  // the capture phase (the composer's own file drop stops propagation, so a bubbling listener on
  // the window never hears it): otherwise the overlay could stay up over a drop already taken.
  // The target is kept: the overlay's own drop listener still reads it after this has run.
  useEffect(() => {
    const close = () => setDrag({ active: false, target: drag.target });
    window.addEventListener("drop", close, true);
    window.addEventListener("dragend", close, true);
    return () => {
      window.removeEventListener("drop", close, true);
      window.removeEventListener("dragend", close, true);
    };
  }, []);

  const host = zones.keys().next().value === id;
  const shown = state.active && host;

  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrag({ active: false, target: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown]);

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
    // The chat under the drop; a scripted drop without a position falls back to the last target.
    const target = zoneAt(e.clientX, e.clientY) ?? drag.target;
    setDrag({ active: false, target: null });
    if (target === null) return;
    zones.get(target)?.take([...(e.dataTransfer?.files ?? [])]);
  }, []);
  const takeDrop = useCallback((el: HTMLDivElement | null) => el?.addEventListener("drop", onDrop), [onDrop]);

  if (!shown) return null;
  const box = state.target === null ? null : (zones.get(state.target)?.el.getBoundingClientRect() ?? null);
  return createPortal(
    <div
      ref={takeDrop}
      data-testid="chat-drop-overlay"
      data-target-zones={zones.size}
      className="fixed inset-0 z-[100] bg-bg/55 backdrop-blur-md backdrop-saturate-150 motion-safe:animate-[am-fade-in_var(--motion-fast)_var(--motion-easing)]"
      onDragOver={(e) => {
        e.preventDefault();
        const target = zoneAt(e.clientX, e.clientY);
        e.dataTransfer.dropEffect = target === null ? "none" : "copy";
        setDrag({ active: true, target });
      }}
      onDragLeave={(e) => {
        // Only leaving the window itself closes it; crossing the overlay's own children does not.
        if (e.relatedTarget === null) setDrag({ active: false, target: null });
      }}
    >
      {box === null ? null : (
        <div
          data-testid="chat-drop-target"
          className="pointer-events-none fixed flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-text-muted/50 border-dashed bg-surface/40 transition-[left,top,width,height] duration-150 ease-out"
          style={{
            left: box.left + TARGET_INSET_PX,
            top: box.top + TARGET_INSET_PX,
            width: Math.max(0, box.width - TARGET_INSET_PX * 2),
            height: Math.max(0, box.height - TARGET_INSET_PX * 2),
          }}
        >
          <div className="flex size-12 items-center justify-center rounded-full bg-surface-2 text-text">
            <PaperclipIcon className="size-5" aria-hidden />
          </div>
          <p className="font-medium text-lg text-text">Drop to attach</p>
          <p className="px-4 text-center text-sm text-text-muted">Images and files are added to this chat's message.</p>
        </div>
      )}
    </div>,
    container ?? document.body,
  );
}
