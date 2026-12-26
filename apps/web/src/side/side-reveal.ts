import { ARTIFACT_PUBLISH_TOOL, artifactOfToolCall, type SideRevealDecision, type SideRevealKind, sideRevealDecision, sideRevealShow, sideRevealToolOf, type ThreadEvent } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { getThreadMeta } from "@/data/store";
import type { ThreadView } from "@/data/thread-view";
import { onThreadFold } from "@/data/use-thread";
import { getActiveChat } from "@/dock/dock-store";
import { getSideLayout, toggleRight } from "./side-layout-store";
import { SIDE_PANEL_ID } from "./ids";
import { activateTab, activeTabId, appendBackgroundTab, selectChatTab, sideTabsOf } from "./side-tabs-store";

/*
 * Card AFT-548 (2026-12-16): one "reveal in side panel" path for every agent tool that puts
 * something in the right side panel (contracts `SIDE_REVEAL_TOOLS`). Once such a tool's result is
 * in (a success, live, never history), the kind's target finds (or makes) the chat's tab that holds
 * the item the agent just opened. Then, when the call shows (`show`, its default per tool):
 *  - the chat is the one the side column follows: that tab becomes the active one and the column
 *    opens when it is closed;
 *  - the owner is in another chat with the column open: the column, one for every chat, shows the
 *    tab too, unless the owner is typing in it;
 *  - otherwise the column stays as it is and a hint shows on the side-panel toggle, so nothing takes
 *    the owner's focus: in the owner's chat it names the agent's ("Agent opened Browser in <chat>",
 *    a click goes there with the column open); back in the agent's chat, "Agent opened Browser".
 * A kind with no target of its own gets its chat's tab of that kind (the active one, else the last,
 * else a new one), so a future side-panel tool needs only its entry in `SIDE_REVEAL_TOOLS`.
 */

export interface RevealCall {
  readonly name: string;
  readonly input: unknown;
  readonly show: boolean;
  /** The tool's result text (`terminal_open` names its terminal there). */
  readonly output: string;
}

/** Finds (or makes) the chat's tab showing what the call opened; null when there is none. */
export type RevealTarget = (chatKey: string, call: RevealCall) => Promise<string | null> | string | null;

/** The chat's tab of `kind`: the active one, else the last, else (when `make`) a new one in the background. */
export const tabOfKindFor = (chatKey: string, kind: SideRevealKind, make: boolean): string | null => {
  const tabs = sideTabsOf(chatKey).filter((t) => t.kind === kind);
  const active = activeTabId(chatKey);
  const tab = tabs.find((t) => t.id === active) ?? tabs.at(-1);
  if (tab !== undefined) return tab.id;
  return make ? appendBackgroundTab(chatKey, kind) : null;
};

const defaultTarget =
  (kind: SideRevealKind): RevealTarget =>
  (chatKey, call) =>
    tabOfKindFor(chatKey, kind, call.show);

// ------------------------------------------------------------ the hints

/** Per chat: the kind an agent revealed while the owner was in another chat. */
const hints = new Map<string, SideRevealKind>();
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const revealHintOf = (chatKey: string | null | undefined): SideRevealKind | null =>
  chatKey === null || chatKey === undefined ? null : (hints.get(chatKey) ?? null);

export const useRevealHint = (chatKey: string | null | undefined): SideRevealKind | null =>
  useSyncExternalStore(subscribe, () => revealHintOf(chatKey));

export const clearRevealHint = (chatKey: string | null | undefined): void => {
  if (chatKey !== null && chatKey !== undefined && hints.delete(chatKey)) emit();
};

const setRevealHint = (chatKey: string, kind: SideRevealKind): void => {
  // The newest last: the toggle names the latest chat an agent revealed in.
  hints.delete(chatKey);
  hints.set(chatKey, kind);
  emit();
};

export interface ElsewhereHint {
  readonly chatKey: string;
  readonly kind: SideRevealKind;
}

let elsewhereCache: ElsewhereHint | null = null;

/** The latest hint of a chat other than `activeKey` (the owner is typing there), or null. */
export const revealHintElsewhere = (activeKey: string | null | undefined): ElsewhereHint | null => {
  let found: ElsewhereHint | null = null;
  for (const [chatKey, kind] of hints) if (chatKey !== activeKey) found = { chatKey, kind };
  // The same object while nothing changed (a stable snapshot for useSyncExternalStore).
  if (found !== null && elsewhereCache?.chatKey === found.chatKey && elsewhereCache.kind === found.kind) return elsewhereCache;
  elsewhereCache = found;
  return found;
};

export const useRevealHintElsewhere = (activeKey: string | null | undefined): ElsewhereHint | null =>
  useSyncExternalStore(subscribe, () => revealHintElsewhere(activeKey));

// ------------------------------------------------------------ the reveal

/** The owner's keyboard is in the column: no other chat's agent may take the tab from under it. */
const ownerInColumn = (): boolean =>
  typeof document !== "undefined" && document.activeElement?.closest(`#${SIDE_PANEL_ID}`) != null;

/** The hint was followed: its chat's current tab shows. */
export const showHinted = (chatKey: string): void => {
  const tabId = activeTabId(chatKey);
  if (tabId !== null) activateTab(chatKey, tabId);
  clearRevealHint(chatKey);
};

/** Brings a chat's tab to the front, or only hints at it (see the header). */
export const showTab = (chatKey: string, tabId: string, kind: SideRevealKind): SideRevealDecision => {
  if (!sideTabsOf(chatKey).some((t) => t.id === tabId)) return "none";
  const mine = sideRevealDecision({ show: true, chatKey, activeChatKey: getActiveChat()?.key ?? null }) === "reveal";
  const { rightOpen } = getSideLayout();
  if (mine || !rightOpen || !ownerInColumn()) activateTab(chatKey, tabId);
  else selectChatTab(chatKey, tabId);
  if (mine || (rightOpen && !ownerInColumn())) {
    clearRevealHint(chatKey);
    if (!rightOpen) toggleRight();
    return "reveal";
  }
  setRevealHint(chatKey, kind);
  return "hint";
};

/**
 * Follows one side-panel tool call's result in `chatKey`: its item goes in the chat's tab, which
 * is revealed or hinted (see the header). Null for a tool that is not a side-panel one.
 */
export const revealSideTool = async (
  chatKey: string,
  name: string,
  input: unknown,
  targets: ReadonlyMap<SideRevealKind, RevealTarget>,
  output = "",
): Promise<SideRevealDecision | null> => {
  const tool = sideRevealToolOf(name);
  if (tool === null) return null;
  const show = sideRevealShow(tool, input);
  const target = targets.get(tool.kind) ?? defaultTarget(tool.kind);
  const tabId = await target(chatKey, { name, input, show, output });
  return show && tabId !== null ? showTab(chatKey, tabId, tool.kind) : "none";
};

// ------------------------------------------------------------ following results

/** How many followed tool calls are remembered: a replay comes right after its batch, never hundreds later. */
export const FOLLOWED_MAX = 256;

/**
 * Records `key` in `seen` (insertion-ordered), forgetting the oldest past `max`, so the set stays
 * bounded for as long as the renderer runs. True when it was not there yet.
 */
export const rememberOnce = (seen: Set<string>, key: string, max = FOLLOWED_MAX): boolean => {
  if (seen.has(key)) return false;
  seen.add(key);
  for (const old of seen) {
    if (seen.size <= max) break;
    seen.delete(old);
  }
  return true;
};

/** Tool calls already followed (a replay of the same batch must not reveal again). */
const followed = new Set<string>();

const liveResult = (threadId: string, e: ThreadEvent, view: ThreadView, heldSince: number): boolean => {
  const at = Date.parse(e.at);
  if (Number.isFinite(at) && at >= heldSince) return true;
  const running = view.turns.findLast((t) => t.turnId === e.turnId)?.state === "running";
  return running && (getThreadMeta(threadId)?.status ?? "idle") !== "idle";
};

/** The tool call a result answers. */
const partOf = (view: ThreadView, e: ThreadEvent) => {
  if (e.body.type !== "tool-result") return undefined;
  const id = e.body.toolCallId;
  const part = view.turns.findLast((t) => t.turnId === e.turnId)?.parts.find((p) => p.kind === "tool" && p.toolCallId === id);
  return part?.kind === "tool" ? part : undefined;
};
const nameOf = (view: ThreadView, e: ThreadEvent): string => partOf(view, e)?.name ?? "";

/** The side-panel tool call a result answers: its name and input. */
const callOf = (view: ThreadView, e: ThreadEvent): { name: string; input: unknown } | null => {
  if (e.body.type !== "tool-result") return null;
  const part = partOf(view, e);
  if (part === undefined) return null;
  // An agent that does not name its tools (Muse) still says what it published in the result.
  const name = artifactOfToolCall(part.name, e.body.output, e.body.isError) === null ? part.name : ARTIFACT_PUBLISH_TOOL;
  return sideRevealToolOf(name) === null ? null : { name, input: part.input };
};

/** What a result asks of the panel itself (`panel-effects.ts`); true when it was one. */
export type EffectFollower = (threadId: string, name: string, output: string) => boolean;

/** Starts following the side-panel tools' results; returns the stop. */
export const installSideReveal = (targets: ReadonlyMap<SideRevealKind, RevealTarget>, follow: EffectFollower = () => false): (() => void) =>
  onThreadFold((threadId, events, view, heldSince) => {
    for (const e of events) {
      if (e.body.type !== "tool-result" || e.body.isError || e.body.parentToolCallId !== undefined) continue;
      const key = `${threadId}:${e.body.toolCallId}`;
      if (followed.has(key) || !liveResult(threadId, e, view, heldSince)) continue;
      const c = callOf(view, e);
      const acted = follow(threadId, nameOf(view, e), e.body.output);
      if (c === null && !acted) continue;
      rememberOnce(followed, key);
      if (c !== null) void revealSideTool(threadId, c.name, c.input, targets, e.body.output);
    }
  });
