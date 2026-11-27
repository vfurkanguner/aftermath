import {
  type AttachmentRef,
  type AttachmentRejectedReason,
  type MediaKind,
  MAX_ATTACHMENTS_PER_MESSAGE,
  UPLOAD_CHUNK_BYTES,
  mediaKindOf,
} from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call } from "@/data/connection";

export interface TrayItem {
  localId: string;
  name: string;
  size: number;
  /** A `blob:` URL of the local file; empty for an attachment restored after a failed send. */
  previewUrl: string;
  kind: "image" | "video" | null;
  state: "uploading" | "ready" | "error";
  error: string | null;
  ref: AttachmentRef | null;
  /** The server's id once `BeginAttachment` answered; the one `readyIds` carries. */
  attachmentId: string | null;
}

export const TRAY_FULL_ERROR = `Up to ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`;
const COPY_IMAGE_TOO_LARGE = "Too large — images up to 3.75 MB";
const COPY_VIDEO_TOO_LARGE = "Too large — videos up to 100 MB";
const COPY_UNSUPPORTED = "Not a supported image or video (PNG, JPEG, GIF, WebP, MP4, WebM)";
const COPY_MISMATCH = "The file's content does not match its type";
const COPY_TOO_MANY = "Too many uploads in progress";
const COPY_ALREADY_SENT = "Already sent; remove it";
const COPY_FAILED = "Upload failed";
const RESTORED_NAME = "Attachment";

/** Copy for a rejection; the size limit is picked by the judged kind, else the `File.type` family. */
export const rejectionCopy = (
  reason: AttachmentRejectedReason,
  kind: MediaKind | null,
  fileType: string,
): string => {
  switch (reason) {
    case "too-large":
      return (kind ?? mediaKindOf(fileType)) === "video" ? COPY_VIDEO_TOO_LARGE : COPY_IMAGE_TOO_LARGE;
    case "unsupported-type":
      return COPY_UNSUPPORTED;
    case "type-mismatch":
      return COPY_MISMATCH;
    case "too-many":
      return COPY_TOO_MANY;
    case "already-sent":
      return COPY_ALREADY_SENT;
    default:
      return COPY_FAILED;
  }
};

const errorCopy = (error: unknown, fileType: string): string => {
  if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "AttachmentRejected") {
    const e = error as unknown as { reason: AttachmentRejectedReason; kind: MediaKind | null };
    return rejectionCopy(e.reason, e.kind, fileType);
  }
  return COPY_FAILED;
};

/** A first message that failed to send keeps its uploaded ids; they come back as ready items. */
export interface RestoredAttachments {
  ids: string[];
  rejection: { attachmentId: string | undefined; reason: AttachmentRejectedReason; kind: MediaKind | null } | null;
}

let localCounter = 0;
const nextLocalId = (): string => `att-${(localCounter += 1)}`;

const restoredItem = (id: string, restored: RestoredAttachments): TrayItem => {
  const rejected = restored.rejection?.attachmentId === id ? restored.rejection : null;
  return {
    localId: nextLocalId(),
    name: RESTORED_NAME,
    size: 0,
    previewUrl: "",
    kind: null,
    state: rejected === null ? "ready" : "error",
    error: rejected === null ? null : rejectionCopy(rejected.reason, rejected.kind, ""),
    ref: null,
    attachmentId: id,
  };
};

const kindOfFile = (file: File): "image" | "video" | null => mediaKindOf(file.type);

export interface AttachmentTray {
  items: TrayItem[];
  add(files: File[]): void;
  /** Discards the upload on the server and revokes the preview. */
  remove(localId: string): void;
  /** Discards and revokes every item. */
  clear(): void;
  /** Takes every item out without discarding (their ids are bound to a send in flight). */
  hold(): TrayItem[];
  /** Puts held items back after a failed send, marking the one the server refused. */
  restore(held: TrayItem[], rejection: RestoredAttachments["rejection"]): void;
  /** Revokes previews of held items once their send succeeded. */
  release(held: TrayItem[]): void;
  readyIds: string[];
  blocking: boolean;
  trayError: string | null;
}

const revoke = (item: TrayItem): void => {
  if (item.previewUrl !== "") URL.revokeObjectURL(item.previewUrl);
};

/**
 * A tray's state, outside React so it outlives its composer: an open panel's tray is kept
 * (keyed by thread or draft id) until the panel closes. In-flight uploads patch the slot,
 * mounted or not.
 */
interface TraySlot {
  items: TrayItem[];
  trayError: string | null;
  /** Local ids removed (or cleared) while their upload still ran: the upload cleans itself up. */
  readonly dropped: Set<string>;
  /** The mounted tray's re-render, if one is mounted. */
  listener: (() => void) | null;
  /** The panel closed: nothing can show this tray again. */
  closed: boolean;
}

const newSlot = (items: TrayItem[]): TraySlot => ({
  items,
  trayError: null,
  dropped: new Set(),
  listener: null,
  closed: false,
});

const keptSlots = new Map<string, TraySlot>();

const disposeItem = (slot: TraySlot, item: TrayItem): void => {
  revoke(item);
  if (item.state === "uploading") slot.dropped.add(item.localId);
  else if (item.attachmentId !== null) {
    const attachmentId = item.attachmentId;
    void call((c) => c.DiscardAttachment({ attachmentId }));
  }
  // An uploading item may already hold an id; the upload loop discards it when it next looks.
};

/** Discards a kept tray (its panel closed): every upload discarded, every preview revoked. */
export const discardKeptTray = (key: string): void => {
  const slot = keptSlots.get(key);
  if (slot === undefined) return;
  keptSlots.delete(key);
  slot.closed = true;
  for (const item of slot.items) disposeItem(slot, item);
  slot.items = [];
};

/**
 * `keepKey` keeps the tray across remounts until `discardKeptTray(keepKey)`; without it the
 * tray is discarded when the composer unmounts.
 */
export function useAttachmentTray(restored?: RestoredAttachments, keepKey?: string): AttachmentTray {
  const [slot] = useState<TraySlot>(() => {
    const fresh = restored === undefined ? [] : restored.ids.map((id) => restoredItem(id, restored));
    if (keepKey === undefined) return newSlot(fresh);
    const kept = keptSlots.get(keepKey);
    if (kept !== undefined) {
      // Idempotent, so a double-invoked initializer never adds the same restored id twice.
      const have = new Set(kept.items.map((i) => i.attachmentId));
      kept.items = [...kept.items, ...fresh.filter((i) => !have.has(i.attachmentId))];
      return kept;
    }
    const created = newSlot(fresh);
    keptSlots.set(keepKey, created);
    return created;
  });
  const [, rerender] = useState(0);
  const items = slot.items;
  const trayError = slot.trayError;
  const itemsRef = useMemo(
    () => ({
      get current() {
        return slot.items;
      },
    }),
    [slot],
  );
  const dropped = useMemo(() => ({ current: slot.dropped }), [slot]);
  const mounted = useRef(false);
  /** What this render showed, so the mount effect re-renders only if the slot moved on. */
  const rendered = useRef({ items, trayError });
  rendered.current = { items, trayError };

  const notify = useCallback(() => slot.listener?.(), [slot]);
  const setItems = useCallback(
    (next: TrayItem[]) => {
      if (slot.closed) return;
      slot.items = next;
      notify();
    },
    [slot, notify],
  );
  const setTrayError = useCallback(
    (next: string | null) => {
      // A late upload error for a closed panel's tray has nowhere to go.
      if (slot.closed) return;
      slot.trayError = next;
      notify();
    },
    [slot, notify],
  );
  const patch = useCallback(
    (localId: string, change: Partial<TrayItem>) => {
      if (!itemsRef.current.some((i) => i.localId === localId)) return;
      setItems(itemsRef.current.map((i) => (i.localId === localId ? { ...i, ...change } : i)));
    },
    [itemsRef, setItems],
  );

  const discard = (attachmentId: string | null): void => {
    if (attachmentId !== null) void call((c) => c.DiscardAttachment({ attachmentId }));
  };

  const upload = useCallback(
    async (localId: string, file: File): Promise<void> => {
      let attachmentId: string | null = null;
      const fail = (error: unknown): void => {
        if (dropped.current.has(localId)) return discard(attachmentId);
        patch(localId, { state: "error", error: errorCopy(error, file.type) });
      };
      try {
        const begun = await call((c) => c.BeginAttachment({ name: file.name, mime: file.type, size: file.size }));
        if (!begun.ok) return fail(begun.error);
        const id = begun.value.attachmentId;
        attachmentId = id;
        patch(localId, { attachmentId: id });
        for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
          if (dropped.current.has(localId)) return discard(id);
          const bytes = new Uint8Array(await file.slice(offset, offset + UPLOAD_CHUNK_BYTES).arrayBuffer());
          const appended = await call((c) => c.AppendAttachmentChunk({ attachmentId: id, offset, bytes }));
          if (!appended.ok) return fail(appended.error);
        }
        if (dropped.current.has(localId)) return discard(id);
        const committed = await call((c) => c.CommitAttachment({ attachmentId: id }));
        if (!committed.ok) return fail(committed.error);
        if (dropped.current.has(localId)) return discard(id);
        patch(localId, {
          state: "ready",
          ref: committed.value,
          kind: committed.value.kind,
          attachmentId: committed.value.id,
        });
      } catch (error) {
        // An unreadable file (moved, deleted, a folder) or a thrown call: "Upload failed", row discarded.
        fail(error);
        discard(attachmentId);
      } finally {
        dropped.current.delete(localId);
      }
    },
    [patch],
  );

  const add = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - itemsRef.current.length);
      setTrayError(files.length > room ? TRAY_FULL_ERROR : null);
      const taken = files.slice(0, room);
      const fresh: TrayItem[] = taken.map((file) => ({
        localId: nextLocalId(),
        name: file.name,
        size: file.size,
        previewUrl: URL.createObjectURL(file),
        kind: kindOfFile(file),
        state: "uploading",
        error: null,
        ref: null,
        attachmentId: null,
      }));
      if (fresh.length === 0) return;
      setItems([...itemsRef.current, ...fresh]);
      fresh.forEach((item, i) => void upload(item.localId, taken[i] as File));
    },
    [setItems, upload],
  );

  const dispose = useCallback((item: TrayItem): void => disposeItem(slot, item), [slot]);

  const remove = useCallback(
    (localId: string) => {
      const item = itemsRef.current.find((i) => i.localId === localId);
      if (item === undefined) return;
      dispose(item);
      setItems(itemsRef.current.filter((i) => i.localId !== localId));
      setTrayError(null);
    },
    [dispose, setItems],
  );

  const clear = useCallback(() => {
    for (const item of itemsRef.current) dispose(item);
    setItems([]);
    setTrayError(null);
  }, [dispose, setItems]);

  const hold = useCallback((): TrayItem[] => {
    const held = itemsRef.current;
    setItems([]);
    setTrayError(null);
    return held;
  }, [setItems]);

  const restore = useCallback(
    (held: TrayItem[], rejection: RestoredAttachments["rejection"]) => {
      // Unmounted mid-send (or its panel closed): nothing can show them, so they are
      // discarded rather than orphaned. A kept tray that is merely unmounted takes them back.
      if (slot.closed || (keepKey === undefined && !mounted.current)) {
        for (const item of held) dispose(item);
        return;
      }
      const marked = held.map((i): TrayItem =>
        rejection?.attachmentId !== undefined && i.attachmentId === rejection.attachmentId
          ? { ...i, state: "error", error: rejectionCopy(rejection.reason, rejection.kind, "") }
          : i,
      );
      const all = [...marked, ...itemsRef.current];
      const overflow = Math.max(0, all.length - MAX_ATTACHMENTS_PER_MESSAGE);
      // Files added during the send are newer: keep the newest, drop the oldest.
      for (const item of all.slice(0, overflow)) dispose(item);
      setItems(all.slice(overflow));
      if (overflow > 0) setTrayError(TRAY_FULL_ERROR);
    },
    [dispose, keepKey, setItems, slot],
  );

  const release = useCallback((held: TrayItem[]) => held.forEach(revoke), []);

  // Leaving the chat discards what was never sent, unless the tray is kept for its panel.
  // Deferred a microtask so a StrictMode remount (cleanup, then setup at once) discards nothing.
  useEffect(() => {
    mounted.current = true;
    const listener = (): void => rerender((n) => n + 1);
    slot.listener = listener;
    // Uploads may have patched the slot between render and this effect.
    if (slot.items !== rendered.current.items || slot.trayError !== rendered.current.trayError) {
      listener();
    }
    return () => {
      mounted.current = false;
      if (slot.listener === listener) slot.listener = null;
      if (keepKey !== undefined) return;
      queueMicrotask(() => {
        if (mounted.current) return;
        for (const item of itemsRef.current) dispose(item);
      });
    };
  }, [dispose, itemsRef, keepKey, slot]);

  const readyIds = useMemo(
    () => items.flatMap((i) => (i.state === "ready" && i.attachmentId !== null ? [i.attachmentId] : [])),
    [items],
  );
  const blocking = items.some((i) => i.state !== "ready");

  return { items, add, remove, clear, hold, restore, release, readyIds, blocking, trayError };
}
