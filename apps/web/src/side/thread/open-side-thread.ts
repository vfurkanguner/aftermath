import { getSideLayout, toggleRight, useSideLayout } from "../side-layout-store";
import { openThreadTab, type SideThreadRef, useSideTabs } from "../side-tabs-store";

export type { SideThreadRef };

const same = (a: SideThreadRef | undefined, b: SideThreadRef): boolean => a?.threadId === b.threadId && a.toolCallId === b.toolCallId;

/** Shows a thread's sub-thread beside it: its tab in the side panel, which opens if it was closed. */
export const openSideThread = (chatKey: string, ref: SideThreadRef, title: string): void => {
  openThreadTab(chatKey, ref, title);
  if (!getSideLayout().rightOpen) toggleRight();
};

/** Whether `ref` is what the side panel shows beside `chatKey` now. */
export const useOpenSideThread = (chatKey: string, ref: SideThreadRef): boolean => {
  const { tabs, activeId } = useSideTabs(chatKey);
  const { rightOpen } = useSideLayout();
  return rightOpen && same(tabs.find((t) => t.id === activeId)?.thread, ref);
};
