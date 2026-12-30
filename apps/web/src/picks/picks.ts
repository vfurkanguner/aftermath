import { DESIGN_TARGET_KINDS, isLocalPage, MAX_ATTACHMENTS_PER_MESSAGE, type PagePick, type StoredAttachmentRef } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { uploadAttachment } from "@/chat/attachments";
import { getSideLayout, toggleRight } from "@/side/side-layout-store";
import { activateTab, keyOfTab } from "@/side/side-tabs-store";

/*
 * What the owner selected on pages of the side panel's browser: it waits, by chat, for that chat's
 * next message, which takes it along with its picture. Once sent, the page says who changes it, and
 * how it looked before and after is kept on this Mac.
 */

export interface Picked extends BrowserPick {
  /** The Browser tab it was selected on; empty for one taken back out of the queue. */
  readonly tabId: string;
  /** The page does not show it any more. */
  readonly gone: boolean;
  /** Its picture on the server, once it was uploaded. */
  readonly attachmentId: string | null;
}

const NONE: ReadonlyArray<Picked> = [];
const byChat = new Map<string, ReadonlyArray<Picked>>();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const put = (chatKey: string, list: ReadonlyArray<Picked>): void => {
  if (list.length === 0) byChat.delete(chatKey);
  else byChat.set(chatKey, list);
  for (const l of listeners) l();
};

const page = (): BrowserBridge | undefined => window.aftermathShell?.browser;
/** Tells the pages these were selected on which of them stay, and what they say meanwhile. */
const keepOnPages = (tabIds: Iterable<string>, list: ReadonlyArray<Picked>, mark: string | null): void => {
  for (const tabId of new Set(tabIds)) {
    const key = tabId === "" ? null : keyOfTab(tabId);
    if (key !== null) page()?.keepPicks(key, tabId, list.filter((p) => p.tabId === tabId).map((p) => p.id), mark);
  }
};

export const picksOf = (chatKey: string): ReadonlyArray<Picked> => byChat.get(chatKey) ?? NONE;
export const usePicks = (chatKey: string): ReadonlyArray<Picked> => useSyncExternalStore(subscribe, () => picksOf(chatKey));

export const addPick = (chatKey: string, tabId: string, pick: BrowserPick): void => put(chatKey, [...picksOf(chatKey), { ...pick, tabId, gone: false, attachmentId: null }]);
export const pickGone = (chatKey: string, id: string, gone: boolean): void => {
  if (picksOf(chatKey).some((p) => p.id === id && p.gone !== gone)) put(chatKey, picksOf(chatKey).map((p) => (p.id === id ? { ...p, gone } : p)));
};
export const dropPicks = (chatKey: string, ids: ReadonlyArray<string>): void => {
  const before = picksOf(chatKey);
  const left = before.filter((p) => !ids.includes(p.id));
  put(chatKey, left);
  keepOnPages(before.map((p) => p.tabId), left, null);
};
/** Out of the composer with the message that takes them; `putPicksBack` when it could not be sent. */
export const takePicks = (chatKey: string): ReadonlyArray<Picked> => {
  const taken = picksOf(chatKey);
  if (taken.length > 0) put(chatKey, NONE);
  return taken;
};
export const putPicksBack = (chatKey: string, list: ReadonlyArray<Picked>): void => {
  if (list.length === 0) return;
  const all = [...list, ...picksOf(chatKey)];
  put(chatKey, all);
  keepOnPages(all.map((p) => p.tabId), all, null);
};
/** The server no longer has this picture: it is uploaded anew with the next message. */
export const pictureRefused = (chatKey: string, attachmentId: string): void => {
  const all = picksOf(chatKey);
  if (all.some((p) => p.attachmentId === attachmentId)) put(chatKey, all.map((p) => (p.attachmentId === attachmentId ? { ...p, attachmentId: null } : p)));
};
/** A draft became a thread. */
export const rekeyPicks = (from: string, to: string): void => {
  const list = picksOf(from);
  if (list.length === 0) return;
  byChat.delete(from);
  put(to, [...picksOf(to), ...list]);
};

/** Selects on a tab's page; the line at its bottom says what another site's page is good for. */
export const startPicking = (chatKey: string, tabId: string, url: string, agent: string): void =>
  page()?.pick(chatKey, tabId, true, isLocalPage(url) ? null : `${agent} gets a picture and the text`);
export const stopPicking = (chatKey: string, tabId: string): void => page()?.pick(chatKey, tabId, false, null);

/** What the page no longer shows is let go, and its page selects again. */
export const pickAgain = (chatKey: string, agent: string): void => {
  const gone = picksOf(chatKey).filter((p) => p.gone);
  const last = gone.at(-1);
  dropPicks(chatKey, gone.map((p) => p.id));
  if (last === undefined || keyOfTab(last.tabId) !== chatKey) return;
  activateTab(chatKey, last.tabId);
  if (!getSideLayout().rightOpen) toggleRight();
  startPicking(chatKey, last.tabId, last.url, agent);
};

// ------------------------------------------------------------ the message

/** Decoded here: the window's rules let `fetch` read no `data:` address. */
const fileOf = (p: Picked, n: number): File | null =>
  p.picture === null ? null : new File([Uint8Array.from(atob(p.picture.slice(p.picture.indexOf(",") + 1)), (c) => c.charCodeAt(0))], `selected-${n}.png`, { type: "image/png" });

/** Uploads the pictures and says each pick as the message does; `first`: the number of the first picture. Null: one could not be uploaded. */
export const pickedForMessage = async (list: ReadonlyArray<Picked>, first: number): Promise<{ readonly picks: ReadonlyArray<PagePick>; readonly held: ReadonlyArray<Picked>; readonly ids: ReadonlyArray<string>; readonly ok: boolean }> => {
  const ids: string[] = [];
  const picks: PagePick[] = [];
  const held: Picked[] = [];
  let ok = true;
  for (const [i, p] of list.entries()) {
    let id = p.attachmentId;
    if (ok && id === null && first + ids.length <= MAX_ATTACHMENTS_PER_MESSAGE) {
      const file = fileOf(p, i + 1);
      const up = file === null ? null : await uploadAttachment(file, { dropped: () => false });
      if (up !== null && !up.ok) ok = false;
      id = up?.ok === true ? up.ref.id : null;
    }
    held.push({ ...p, attachmentId: id });
    // One uploaded before (its message was taken back) may not fit any more: it goes without its picture.
    if (first + ids.length > MAX_ATTACHMENTS_PER_MESSAGE) id = null;
    if (id !== null) ids.push(id);
    picks.push({ target: { label: p.label, kind: p.kind, selector: p.selector }, page: p.title, url: p.url, html: p.html, image: id === null ? null : first + ids.length - 1 });
  }
  return { picks, held, ids, ok };
};

/** Picks of a message taken back out of the queue; their pictures are still with the server. */
export const picksBack = (picks: ReadonlyArray<PagePick>, attachments: ReadonlyArray<Pick<StoredAttachmentRef, "id">>): ReadonlyArray<Picked> =>
  picks.map((p) => ({
    id: crypto.randomUUID(),
    kind: DESIGN_TARGET_KINDS.find((k) => k === p.target.kind) ?? "area",
    label: p.target.label,
    selector: p.target.selector,
    html: p.html,
    url: p.url,
    title: p.page,
    picture: null,
    region: { x: 0, y: 0, width: 0, height: 0 },
    before: null,
    tabId: "",
    gone: false,
    attachmentId: p.image === null ? null : (attachments[p.image - 1]?.id ?? null),
  }));

// ------------------------------------------------------------ once sent

/** Sent from here and not answered yet, by the message's text. */
const sent = new Map<string, ReadonlyArray<Picked>>();
const SENT_MAX = 20;
export const picksSent = (text: string, list: ReadonlyArray<Picked>): void => {
  if (list.length === 0) return;
  sent.set(text, list);
  for (const old of sent.keys()) {
    if (sent.size <= SENT_MAX) break;
    sent.delete(old);
  }
};

export interface PickChange {
  readonly before: string;
  readonly now: string;
}
const CHANGES_KEY = "aftermath.pickChanges.v1";
/** Turns whose pictures are kept: about 40 KB each. */
const CHANGES_MAX = 24;
/** How many of a message's elements are shown before and after. */
const SHOWN_MAX = 3;
let changes: Map<string, ReadonlyArray<PickChange>> | null = null;
const readChanges = (): Map<string, ReadonlyArray<PickChange>> => {
  if (changes !== null) return changes;
  changes = new Map();
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(CHANGES_KEY) ?? "[]");
    if (Array.isArray(raw))
      for (const [turnId, list] of raw as Array<[unknown, unknown]>)
        if (typeof turnId === "string" && Array.isArray(list)) changes.set(turnId, (list as PickChange[]).filter((c) => /^data:image\/jpeg/.test(c?.before) && /^data:image\/jpeg/.test(c?.now)));
  } catch {
    // Damaged or blocked: nothing to show.
  }
  return changes;
};
export const usePickChanges = (turnId: string): ReadonlyArray<PickChange> | undefined => useSyncExternalStore(subscribe, () => readChanges().get(turnId));

/** The page says who is changing what was selected, while the turn runs. */
export const markChanging = (text: string, agent: string): void => {
  const list = sent.get(text);
  if (list !== undefined) keepOnPages(list.map((p) => p.tabId), list, `${agent} is changing this`);
};

/** A dev server puts a change on the page a moment after the file is written. */
const SETTLE_MS = 1200;
/** The turn ended: how each place looks now, next to how it looked, where that differs. */
export const finishChanging = async (turnId: string, text: string): Promise<void> => {
  const list = sent.get(text);
  if (list === undefined) return;
  sent.delete(text);
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  const found: PickChange[] = [];
  for (const p of list.slice(0, SHOWN_MAX)) {
    const key = p.tabId === "" ? null : keyOfTab(p.tabId);
    if (key === null || p.before === null || !isLocalPage(p.url)) continue;
    const now = (await page()?.region(key, p.tabId, p.region)) ?? null;
    if (now !== null && now !== p.before) found.push({ before: p.before, now });
  }
  // Something selected meanwhile stays on its page.
  const tabs = new Set(list.map((p) => p.tabId));
  const still = [...byChat.values()].flat();
  keepOnPages(tabs, still, null);
  if (found.length === 0) return;
  const next = new Map(readChanges());
  next.set(turnId, found);
  for (const old of next.keys()) {
    if (next.size <= CHANGES_MAX) break;
    next.delete(old);
  }
  changes = next;
  for (const l of listeners) l();
  try {
    window.localStorage.setItem(CHANGES_KEY, JSON.stringify([...next]));
  } catch {
    // Full: shown while the app runs.
  }
};
