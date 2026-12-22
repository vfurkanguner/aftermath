import { type DragEvent, useSyncExternalStore } from "react";

/**
 * AFT-639: a sidebar chat row drags between Pinned and Chats (Chats → Pinned pins, Pinned → Chats
 * unpins). The drag carries only this type: no text or Files, so the chat's file drop overlay and
 * text fields ignore it, and only the sidebar's two sections take it.
 */
export const THREAD_DRAG_TYPE = "application/x-aftermath-thread";

/** The chat being dragged and whether it was pinned when the drag began. */
export interface ThreadDrag {
  readonly id: string;
  readonly pinned: boolean;
}

/** Where a drop lands: the Pinned section (or its heading, or its temporary zone), or the Chats list (or its tab). */
export type PinZone = "pinned" | "chats";

export const encodeThreadDrag = (d: ThreadDrag): string => JSON.stringify({ id: d.id, pinned: d.pinned });

export const decodeThreadDrag = (raw: string): ThreadDrag | null => {
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return null;
    const { id, pinned } = v as { id?: unknown; pinned?: unknown };
    return typeof id === "string" && id !== "" && typeof pinned === "boolean" ? { id, pinned } : null;
  } catch {
    return null;
  }
};

/** Whether a drag's types say it is a sidebar chat (the data itself is unreadable until the drop). */
export const carriesThreadDrag = (types: ReadonlyArray<string>): boolean => types.includes(THREAD_DRAG_TYPE);

/** The pin a drop sets: true to pin, false to unpin, null when it changes nothing (same section). */
export const pinForDrop = (drag: ThreadDrag | null, zone: PinZone): boolean | null => {
  if (drag === null) return null;
  const pin = zone === "pinned";
  return drag.pinned === pin ? null : pin;
};

// The drag in progress in this window, so the sidebar can show where it may go (a temporary Pinned
// zone while there is no Pinned section) and outline the section that would take it.
let current: ThreadDrag | null = null;
const listeners = new Set<() => void>();
const set = (next: ThreadDrag | null): void => {
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = (): ThreadDrag | null => current;

export const useThreadDrag = (): ThreadDrag | null => useSyncExternalStore(subscribe, snapshot);

/** A row's `onDragStart`: the chat and its pin go on the drag, moved (never copied). */
export const startThreadDrag = (e: DragEvent<HTMLElement>, drag: ThreadDrag): void => {
  e.dataTransfer.setData(THREAD_DRAG_TYPE, encodeThreadDrag(drag));
  e.dataTransfer.effectAllowed = "move";
  // After the drag has begun: a layout change inside dragstart (the temporary Pinned zone) makes
  // Chromium drop the drag at once.
  setTimeout(() => set(drag), 0);
  // The row may be gone by the end (a drop moves it to the other tree, whose dragend never
  // reaches the window): the window's own end of the drag clears it.
  const end = (): void => {
    window.removeEventListener("dragend", end, true);
    window.removeEventListener("drop", end, true);
    // After the section's own drop handler has read the drag.
    setTimeout(endThreadDrag, 0);
  };
  window.addEventListener("dragend", end, true);
  window.addEventListener("drop", end, true);
};

/** A row's `onDragEnd` (dropped anywhere, or cancelled). */
export const endThreadDrag = (): void => set(null);

/**
 * A section's drag handlers: it takes a sidebar chat that would change pin there (`dropEffect`
 * move), and nothing else (no `preventDefault`, so the browser refuses the drop). `over` says
 * whether the pointer is on it, for its outline; `onPin` gets the chat and its new pin.
 */
export function pinDropHandlers(
  zone: PinZone,
  onPin: (id: string, pinned: boolean) => void,
  over?: (on: boolean) => void,
): {
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onDragEnter: (e: DragEvent<HTMLElement>) => void;
  onDragLeave: (e: DragEvent<HTMLElement>) => void;
  onDrop: (e: DragEvent<HTMLElement>) => void;
} {
  const takes = (e: DragEvent<HTMLElement>): boolean =>
    carriesThreadDrag(Array.from(e.dataTransfer.types)) && pinForDrop(current, zone) !== null;
  return {
    onDragEnter: (e) => {
      if (!takes(e)) return;
      e.preventDefault();
      over?.(true);
    },
    onDragOver: (e) => {
      if (!takes(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      over?.(true);
    },
    onDragLeave: (e) => {
      // Leaving for one of its own children is still over it.
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
      over?.(false);
    },
    onDrop: (e) => {
      over?.(false);
      if (!carriesThreadDrag(Array.from(e.dataTransfer.types))) return;
      e.preventDefault();
      const drag = decodeThreadDrag(e.dataTransfer.getData(THREAD_DRAG_TYPE)) ?? current;
      set(null);
      const pin = pinForDrop(drag, zone);
      if (drag !== null && pin !== null) onPin(drag.id, pin);
    },
  };
}
