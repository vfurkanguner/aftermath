import { type DragEvent, useSyncExternalStore } from "react";

/**
 * AFT-639: a sidebar chat row drags between Pinned and Chats (Chats → Pinned pins, Pinned → Chats
 * unpins), and to its place in either: the list shows it there while it is held. The drag carries only this type: no text or Files, so the chat's file drop overlay and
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

/** A place in Pinned or Threads: ahead of `before`, or last. */
export interface ThreadPlace {
  readonly pinned: boolean;
  readonly before: string | null;
}

/** What a section says of a thread held over it: a place in its list, only its pin, or nothing. */
export type DropAnswer = ThreadPlace | "pin" | null;

export interface DragState extends ThreadDrag {
  readonly title: string;
  /** The thread it stood ahead of (null: last); undefined in a list that takes no places. */
  readonly home?: string | null;
  /** Where it would go; null: where it was. */
  readonly place: ThreadPlace | null;
  /** Let go: it stays there while the host takes it. */
  readonly landing: boolean;
}

/** A row's box in its list, from the list's top. */
export interface RowBox {
  readonly id: string;
  readonly top: number;
  readonly height: number;
}

/**
 * The thread a held one goes ahead of (null: last), the pointer at `y`. A row makes room once the
 * pointer is past its middle; having made room its middle is on the other side, so nothing flickers.
 */
export const beforeAt = (rows: ReadonlyArray<RowBox>, held: string, y: number): string | null => {
  const slot = rows.findIndex((r) => r.id === held);
  const middle = (r: RowBox): number => r.top + r.height / 2;
  let at = slot === -1 ? rows.length : slot;
  while (at > 0 && y < middle(rows[at - 1]!)) at -= 1;
  if (slot !== -1 && at === slot) {
    at += 1;
    while (at < rows.length && y > middle(rows[at]!)) at += 1;
  }
  return rows[at]?.id ?? null;
};

/** `ids` with the thread ahead of `before`, else last. */
export const placeId = (ids: ReadonlyArray<string>, id: string, before: string | null): string[] => {
  const out = ids.filter((other) => other !== id);
  const at = before === null ? -1 : out.indexOf(before);
  out.splice(at === -1 ? out.length : at, 0, id);
  return out;
};

/**
 * A part's whole new order: `all` sorted, its `shown` threads as they stand on the screen (a filter
 * leaves the others out, and they keep their places), and the thread ahead of `before`, else after
 * the last one shown.
 */
export const orderWith = (all: ReadonlyArray<string>, shown: ReadonlyArray<string>, id: string, before: string | null): string[] => {
  const known = new Set(all);
  const seen = shown.filter((other) => other !== id && known.has(other));
  const visible = new Set(seen);
  let next = 0;
  const out = all.filter((other) => other !== id).map((other) => (visible.has(other) ? seen[next++]! : other));
  const at = before === null ? -1 : out.indexOf(before);
  const last = seen.at(-1);
  out.splice(at !== -1 ? at : last === undefined ? out.length : out.indexOf(last) + 1, 0, id);
  return out;
};

// The drag in progress in this window, so the sidebar can show the thread where it may go.
let current: DragState | null = null;
const listeners = new Set<() => void>();
const watchers = new Set<() => void>();
const set = (next: DragState | null): void => {
  if (next === current) return;
  // The rows as they stand, before they move (`useMoveMotion`).
  for (const w of watchers) w();
  current = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = (): DragState | null => current;

export const useThreadDrag = (): DragState | null => useSyncExternalStore(subscribe, snapshot);

/** Called right before the drag changes what the sidebar shows. */
export const beforeDragChange = (w: () => void): (() => void) => {
  watchers.add(w);
  return () => watchers.delete(w);
};

const samePlace = (a: ThreadPlace | null, b: ThreadPlace | null): boolean => a === b || (a !== null && b !== null && a.pinned === b.pinned && a.before === b.before);

const hold = (place: ThreadPlace | null): void => {
  if (current !== null && !current.landing && !samePlace(current.place, place)) set({ ...current, place });
};

/** Shows the thread at its place until the returned call. A drag begun since is left alone. */
export const landThread = (drag: ThreadDrag & { readonly title: string }, place: ThreadPlace): (() => void) => {
  const landed: DragState = { id: drag.id, pinned: drag.pinned, title: drag.title, place, landing: true };
  set(landed);
  return () => {
    if (current === landed) set(null);
  };
};

/** A row's `onDragStart`: the chat and its pin go on the drag, moved (never copied). */
export const startThreadDrag = (e: DragEvent<HTMLElement>, drag: ThreadDrag, title: string): void => {
  e.dataTransfer.setData(THREAD_DRAG_TYPE, encodeThreadDrag(drag));
  e.dataTransfer.effectAllowed = "move";
  const row = e.currentTarget.closest<HTMLElement>("[data-move]");
  const home = row === null ? {} : { home: (row.nextElementSibling as HTMLElement | null)?.dataset["move"] ?? null };
  // After the drag has begun: a layout change inside dragstart (the temporary Pinned zone) makes
  // Chromium drop the drag at once.
  setTimeout(() => set({ ...drag, ...home, title, place: null, landing: false }), 0);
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

/** A row's `onDragEnd` (dropped anywhere, or cancelled). One that landed stays until the host has it. */
export const endThreadDrag = (): void => {
  if (current?.landing !== true) set(null);
};

/**
 * A section's drag handlers: it takes a sidebar chat `answer` has a place or a pin for (`dropEffect`
 * move), and nothing else (no `preventDefault`, so the browser refuses the drop). `over` says
 * whether one that only changes its pin is on it, for its outline; `onDrop` gets the chat and where it goes.
 */
export function pinDropHandlers(
  zone: PinZone,
  answer: (e: DragEvent<HTMLElement>, drag: DragState) => DropAnswer,
  onDrop: (drag: DragState, answer: ThreadPlace | "pin") => void,
  over: (on: boolean) => void,
): {
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onDragEnter: (e: DragEvent<HTMLElement>) => void;
  onDragLeave: (e: DragEvent<HTMLElement>) => void;
  onDrop: (e: DragEvent<HTMLElement>) => void;
} {
  const ask = (e: DragEvent<HTMLElement>): DropAnswer =>
    current === null || current.landing || !carriesThreadDrag(Array.from(e.dataTransfer.types)) ? null : answer(e, current);
  const follow = (e: DragEvent<HTMLElement>): void => {
    const found = ask(e);
    over(found === "pin");
    if (found === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    hold(found === "pin" ? null : found);
  };
  return {
    onDragEnter: follow,
    onDragOver: follow,
    onDragLeave: (e) => {
      // Leaving for one of its own children is still over it.
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
      over(false);
      // The section it went on to has said its own place already.
      if (current?.place?.pinned === (zone === "pinned")) hold(null);
    },
    onDrop: (e) => {
      over(false);
      if (!carriesThreadDrag(Array.from(e.dataTransfer.types))) return;
      const found = ask(e);
      const drag = current;
      e.preventDefault();
      if (drag === null || drag.landing) return;
      if (found === null) set(null);
      else onDrop(drag, found);
    },
  };
}
