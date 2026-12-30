import {
  type AttachmentKind,
  type AttachmentRef,
  type AttachmentRejectedReason,
  type AttachmentSecretHit,
  type QueuedAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MEDIA_TYPES,
  UPLOAD_CHUNK_BYTES,
  declaredKindOf,
  mediaKindOf,
} from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call } from "@/data/connection";
import { formatBytes } from "./attachment-kind";
import { formatTag, tagLabelOf, type TagLabel } from "./attachment-tags";

export interface TrayItem {
  localId: string;
  name: string;
  size: number;
  /** A `blob:` URL of a local image or video; empty for other files and for one taken back or restored. */
  previewUrl: string;
  /** The declared kind until the server judged the bytes, then the server's. */
  kind: AttachmentKind | null;
  /** The local file, for a text preview on hover; null for an item restored or taken back. */
  file: File | null;
  /** Secrets the server found in a text file that will be inlined (`CommitAttachment`); masked. */
  secrets: ReadonlyArray<AttachmentSecretHit>;
  state: "uploading" | "ready" | "error";
  error: string | null;
  ref: AttachmentRef | null;
  /** The server's id once `BeginAttachment` answered; the one `readyIds` carries. */
  attachmentId: string | null;
  /** `[Image #1]`: how the message text refers to it (attachment-tags.ts). */
  tag: string;
  label: TagLabel;
}

export const TRAY_FULL_ERROR = `Up to ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`;
const COPY_IMAGE_TOO_LARGE = "Too large, 3.75 MB at most";
const COPY_VIDEO_TOO_LARGE = "Too large, 100 MB at most";
const COPY_TOO_LARGE = "Too large";
const COPY_UNSUPPORTED = "Not a supported image or video (PNG, JPEG, GIF, WebP, MP4, WebM)";
const COPY_MISMATCH = "The file's content does not match its type";
const COPY_TOO_MANY = "Too many uploads in progress";
const COPY_ALREADY_SENT = "Already sent; remove it";
const COPY_FAILED = "Upload failed";
const RESTORED_NAME = "Attachment";

/**
 * Copy for a rejection; the size limit is picked by the judged kind (else the declared one, from
 * `File.type` and the name), and names the cap the server reported.
 */
export const rejectionCopy = (
  reason: AttachmentRejectedReason,
  kind: AttachmentKind | null,
  fileType: string,
  maxBytes?: number,
  fileName = "",
): string => {
  switch (reason) {
    case "too-large": {
      const judged = kind ?? declaredKindOf(fileType, fileName);
      if (judged === "video") return COPY_VIDEO_TOO_LARGE;
      if (judged === "image") return COPY_IMAGE_TOO_LARGE;
      return maxBytes === undefined ? COPY_TOO_LARGE : `Too large, ${formatBytes(maxBytes)} at most`;
    }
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

const errorCopy = (error: unknown, file: File): string => {
  if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "AttachmentRejected") {
    const e = error as unknown as { reason: AttachmentRejectedReason; kind: AttachmentKind | null; maxBytes?: number };
    return rejectionCopy(e.reason, e.kind, file.type, e.maxBytes, file.name);
  }
  return COPY_FAILED;
};

/** The warning a ready item with secrets shows, and the send asks to confirm. */
export const secretWarning = (item: Pick<TrayItem, "name" | "secrets">): string =>
  `${item.name} looks like it holds a secret (${item.secrets.map((s) => `${s.kind} ${s.masked}`).join(", ")})`;

/** The image types an upload may carry, for a file input's `accept`. */
export const IMAGE_ACCEPT = Object.keys(MEDIA_TYPES)
  .filter((mime) => mediaKindOf(mime) === "image")
  .join(",");

export type UploadOutcome =
  | { readonly ok: true; readonly ref: AttachmentRef }
  /** The caller gave the upload up (`dropped()`); its server copy is already discarded. */
  | { readonly ok: false; readonly dropped: true }
  /** A failure; `attachmentId` is the server's id when one is still held (not discarded). */
  | { readonly ok: false; readonly dropped: false; readonly error: string; readonly attachmentId: string | null };

const discardUpload = (attachmentId: string | null): void => {
  if (attachmentId !== null) void call((c) => c.DiscardAttachment({ attachmentId }));
};

/**
 * One chunked upload: `BeginAttachment`, `AppendAttachmentChunk` per `UPLOAD_CHUNK_BYTES`, then
 * `CommitAttachment`. `dropped()` is checked before each chunk and after the commit; a dropped
 * upload discards its server copy. A failed call leaves the copy to the caller (the composer's
 * tray keeps the row until it is removed); an unreadable file or a thrown call discards it.
 */
export const uploadAttachment = async (
  file: File,
  hooks: { readonly dropped: () => boolean; readonly onBegun?: (attachmentId: string) => void },
): Promise<UploadOutcome> => {
  let attachmentId: string | null = null;
  const fail = (error: unknown): UploadOutcome => {
    if (hooks.dropped()) {
      discardUpload(attachmentId);
      return { ok: false, dropped: true };
    }
    return { ok: false, dropped: false, error: errorCopy(error, file), attachmentId };
  };
  try {
    const begun = await call((c) => c.BeginAttachment({ name: file.name, mime: file.type, size: file.size }));
    if (!begun.ok) return fail(begun.error);
    const id = begun.value.attachmentId;
    attachmentId = id;
    hooks.onBegun?.(id);
    for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
      if (hooks.dropped()) return fail(null);
      const bytes = new Uint8Array(await file.slice(offset, offset + UPLOAD_CHUNK_BYTES).arrayBuffer());
      const appended = await call((c) => c.AppendAttachmentChunk({ attachmentId: id, offset, bytes }));
      if (!appended.ok) return fail(appended.error);
    }
    if (hooks.dropped()) return fail(null);
    const committed = await call((c) => c.CommitAttachment({ attachmentId: id }));
    if (!committed.ok) return fail(committed.error);
    if (hooks.dropped()) return fail(null);
    return { ok: true, ref: committed.value };
  } catch (error) {
    // An unreadable file (moved, deleted, a folder) or a thrown call: "Upload failed", discarded.
    const outcome = fail(error);
    discardUpload(attachmentId);
    return outcome.ok || outcome.dropped ? outcome : { ...outcome, attachmentId: null };
  }
};

/** A first message that failed to send keeps its uploaded ids; they come back as ready items. */
export interface RestoredAttachments {
  ids: string[];
  rejection: {
    attachmentId: string | undefined;
    reason: AttachmentRejectedReason;
    kind: AttachmentKind | null;
    maxBytes?: number | undefined;
  } | null;
  /**
   * Each id's kind and file name, by index, handed over with the ids (the store's
   * `takeUnsentAttachmentMeta`). The tags were compacted to the ids' order on send, so the n-th
   * id is `#n` with its own label, whether or not the text still holds the tag.
   */
  meta: ReadonlyArray<{ readonly kind: AttachmentKind | null; readonly name: string }>;
}

let localCounter = 0;
const nextLocalId = (): string => `att-${(localCounter += 1)}`;

const restoredItem = (id: string, index: number, restored: RestoredAttachments): TrayItem => {
  const rejected = restored.rejection?.attachmentId === id ? restored.rejection : null;
  const meta = restored.meta[index];
  const kind = meta?.kind ?? null;
  const label = tagLabelOf(kind);
  return {
    tag: formatTag(label, index + 1),
    label,
    localId: nextLocalId(),
    // The generic name only when the hand-over had none (an empty name, a missing entry).
    name: meta === undefined || meta.name === "" ? RESTORED_NAME : meta.name,
    size: 0,
    previewUrl: "",
    kind,
    file: null,
    secrets: [],
    state: rejected === null ? "ready" : "error",
    error: rejected === null ? null : rejectionCopy(rejected.reason, rejected.kind, "", rejected.maxBytes),
    ref: null,
    attachmentId: id,
  };
};

/** A queued message's attachment, taken back for editing: still pending on the server, so ready. */
/** A file the server has. */
type KeptAttachment = Omit<QueuedAttachment, "mime">;
const queuedItem = (a: KeptAttachment, tag: string, label: TagLabel): TrayItem => ({
  tag,
  label,
  localId: nextLocalId(),
  name: a.name,
  size: a.size,
  previewUrl: "",
  kind: a.kind as AttachmentKind,
  file: null,
  secrets: [],
  state: "ready",
  error: null,
  ref: null,
  attachmentId: a.id,
});

const kindOfFile = (file: File): AttachmentKind => declaredKindOf(file.type, file.name);

export interface AttachmentTray {
  items: TrayItem[];
  /** The items it took (a full tray takes fewer), each with its new tag. */
  add(files: File[]): TrayItem[];
  /** Discards the upload on the server and revokes the preview. */
  remove(localId: string): void;
  /** Discards and revokes every item. */
  clear(): void;
  /** Takes every item out without discarding (their ids are bound to a send in flight). */
  hold(): TrayItem[];
  /** Puts held items back after a failed send, marking the one the server refused. */
  restore(held: TrayItem[], rejection: RestoredAttachments["rejection"]): void;
  /** Revokes previews of held items once their send succeeded; an empty tray numbers from #1 again. */
  release(held: TrayItem[]): void;
  /** Puts a queued message's attachments (taken back for editing) in front of the current items. */
  /**
   * Takes a queued message's attachments back into the tray, numbered on from this draft's own
   * tags. Returns the queued text's tags (`#1..n`, compacted when it was queued) mapped to the new
   * ones, for the text to be renamed with (`renameTags`).
   */
  adopt(attachments: ReadonlyArray<KeptAttachment>): ReadonlyMap<string, string>;
  readyIds: string[];
  blocking: boolean;
  trayError: string | null;
}

/**
 * Diagnostics: preview URLs created and not yet revoked (by URL string, so a second revoke of
 * the same URL, e.g. from a patched copy of an item, counts once), and trays mounted and not
 * yet closed. Holding a `blob:` URL string does not keep its blob alive.
 */
const liveObjectUrls = new Set<string>();
let liveTraySlots = 0;
export const attachmentsDiagnostics = (): { traySlots: number; objectUrls: number } => ({
  traySlots: liveTraySlots,
  objectUrls: liveObjectUrls.size,
});

const createPreviewUrl = (file: File): string => {
  const url = URL.createObjectURL(file);
  liveObjectUrls.add(url);
  return url;
};

const revoke = (item: TrayItem): void => {
  if (item.previewUrl === "") return;
  URL.revokeObjectURL(item.previewUrl);
  liveObjectUrls.delete(item.previewUrl);
};

/**
 * A tray's state, kept outside React state so in-flight uploads patch the current items. A
 * dock panel's composer stays mounted while its tab is hidden or dragged to another group,
 * so the tray lives exactly as long as its composer.
 */
interface TraySlot {
  items: TrayItem[];
  trayError: string | null;
  /** Local ids removed (or cleared) while their upload still ran: the upload cleans itself up. */
  readonly dropped: Set<string>;
  /** The mounted tray's re-render, if one is mounted. */
  listener: (() => void) | null;
  /** The composer is gone: nothing can show this tray again. */
  closed: boolean;
  /** Counted in the diagnostics' live trays: from its first mount until it closes. */
  counted: boolean;
  /**
   * The next tag number. Only ever grows while a message is being written, so a removed
   * attachment's number is never handed to a new one the text might still mean by it.
   */
  nextTag: number;
}

const newSlot = (items: TrayItem[]): TraySlot => ({
  nextTag: items.length + 1,
  items,
  trayError: null,
  dropped: new Set(),
  listener: null,
  closed: false,
  counted: false,
});

const disposeItem = (slot: TraySlot, item: TrayItem): void => {
  revoke(item);
  if (item.state === "uploading") slot.dropped.add(item.localId);
  else if (item.attachmentId !== null) {
    const attachmentId = item.attachmentId;
    void call((c) => c.DiscardAttachment({ attachmentId }));
  }
  // An uploading item may already hold an id; the upload loop discards it when it next looks.
};

/** The composer's tray; whatever it still holds is discarded when the composer unmounts. */
/**
 * `onRelabel`: an upload the server judged a different label than its declared one (a file the OS
 * called `image/png` whose bytes are a PDF): its tag changed from `from` to `to` (same number), and
 * the composer renames it in the text, so the sent tags match what the agent receives.
 */
export function useAttachmentTray(
  restored?: RestoredAttachments,
  onRelabel?: (from: string, to: string) => void,
): AttachmentTray {
  const relabelRef = useRef(onRelabel);
  relabelRef.current = onRelabel;
  const [slot] = useState<TraySlot>(() =>
    newSlot(restored === undefined ? [] : restored.ids.map((id, i) => restoredItem(id, i, restored))),
  );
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

  const upload = useCallback(
    async (localId: string, file: File): Promise<void> => {
      try {
        const r = await uploadAttachment(file, {
          dropped: () => dropped.current.has(localId),
          onBegun: (attachmentId) => patch(localId, { attachmentId }),
        });
        if (r.ok) {
          const item = itemsRef.current.find((i) => i.localId === localId);
          const label = tagLabelOf(r.ref.kind);
          const relabel = item !== undefined && item.label !== label ? { from: item.tag, to: item.tag.replace(item.label, label) } : null;
          patch(localId, {
            state: "ready",
            ref: r.ref,
            kind: r.ref.kind,
            attachmentId: r.ref.id,
            secrets: r.ref.secrets ?? [],
            ...(relabel === null ? {} : { label, tag: relabel.to }),
          });
          if (relabel !== null) relabelRef.current?.(relabel.from, relabel.to);
        } else if (!r.dropped) {
          patch(localId, { state: "error", error: r.error });
        }
      } finally {
        dropped.current.delete(localId);
      }
    },
    [patch, itemsRef],
  );

  const add = useCallback(
    (files: File[]): TrayItem[] => {
      if (files.length === 0) return [];
      const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - itemsRef.current.length);
      setTrayError(files.length > room ? TRAY_FULL_ERROR : null);
      const taken = files.slice(0, room);
      const fresh: TrayItem[] = taken.map((file) => {
        const label = tagLabelOf(kindOfFile(file));
        const tag = formatTag(label, slot.nextTag);
        slot.nextTag += 1;
        return {
          localId: nextLocalId(),
          name: file.name,
          size: file.size,
          // A blob URL only for what the chip shows as a thumbnail. By the type alone: a `.mov` the
          // agent gets as a plain file is still a video to the owner.
          previewUrl: mediaKindOf(file.type) === null ? "" : createPreviewUrl(file),
          kind: kindOfFile(file),
          file,
          secrets: [],
          state: "uploading",
          error: null,
          ref: null,
          attachmentId: null,
          tag,
          label,
        };
      });
      if (fresh.length === 0) return [];
      setItems([...itemsRef.current, ...fresh]);
      fresh.forEach((item, i) => void upload(item.localId, taken[i] as File));
      return fresh;
    },
    [setItems, upload, slot],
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
      // Unmounted mid-send (its panel closed): nothing can show them, so they are discarded
      // rather than orphaned.
      if (slot.closed || !mounted.current) {
        for (const item of held) dispose(item);
        return;
      }
      const marked = held.map((i): TrayItem =>
        rejection?.attachmentId !== undefined && i.attachmentId === rejection.attachmentId
          ? { ...i, state: "error", error: rejectionCopy(rejection.reason, rejection.kind, "", rejection.maxBytes, i.name) }
          : i,
      );
      const all = [...marked, ...itemsRef.current];
      const overflow = Math.max(0, all.length - MAX_ATTACHMENTS_PER_MESSAGE);
      // Files added during the send are newer: keep the newest, drop the oldest.
      for (const item of all.slice(0, overflow)) dispose(item);
      setItems(all.slice(overflow));
      if (overflow > 0) setTrayError(TRAY_FULL_ERROR);
    },
    [dispose, setItems, slot],
  );

  const release = useCallback(
    (held: TrayItem[]) => {
      held.forEach(revoke);
      // The sent message took its tags with it; files attached during the send keep counting on.
      if (slot.items.length === 0) slot.nextTag = 1;
    },
    [slot],
  );

  // The same merge as a failed send's: the limit still holds, the oldest give way. Numbered on
  // from the draft's tags, so a message taken back next to a draft's own attachments never shares
  // a tag with them.
  const adopt = useCallback(
    (attachments: ReadonlyArray<KeptAttachment>): ReadonlyMap<string, string> => {
      const renames = new Map<string, string>();
      const items = attachments.map((a, i) => {
        const label = tagLabelOf(a.kind);
        const tag = formatTag(label, slot.nextTag + i);
        renames.set(formatTag(label, i + 1), tag);
        return queuedItem(a, tag, label);
      });
      slot.nextTag += attachments.length;
      restore(items, null);
      return renames;
    },
    [restore, slot],
  );

  // Leaving the chat (its panel closed, or a draft turned into its thread) discards what was
  // never sent. Deferred a microtask so a StrictMode remount (cleanup, then setup) discards nothing.
  useEffect(() => {
    mounted.current = true;
    if (!slot.counted && !slot.closed) {
      slot.counted = true;
      liveTraySlots += 1;
    }
    const listener = (): void => rerender((n) => n + 1);
    slot.listener = listener;
    // Uploads may have patched the slot between render and this effect.
    if (slot.items !== rendered.current.items || slot.trayError !== rendered.current.trayError) {
      listener();
    }
    return () => {
      mounted.current = false;
      if (slot.listener === listener) slot.listener = null;
      queueMicrotask(() => {
        if (mounted.current) return;
        for (const item of itemsRef.current) dispose(item);
        slot.items = [];
        slot.closed = true;
        if (slot.counted) {
          slot.counted = false;
          liveTraySlots -= 1;
        }
      });
    };
  }, [dispose, itemsRef, slot]);

  const readyIds = useMemo(
    () => items.flatMap((i) => (i.state === "ready" && i.attachmentId !== null ? [i.attachmentId] : [])),
    [items],
  );
  const blocking = items.some((i) => i.state !== "ready");

  return { items, add, remove, clear, hold, restore, release, adopt, readyIds, blocking, trayError };
}
