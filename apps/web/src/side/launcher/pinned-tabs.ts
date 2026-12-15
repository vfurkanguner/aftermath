import type { ActiveChat } from "@/dock/dock-store";
import { kindOf } from "../side-kinds";
import { openBackgroundTab, openNewTab, sideTabsOf } from "../side-tabs-store";
import { pinnedTools } from "./pin-store";

/*
 * A pinned tool keeps a tab in the chat's strip: each pinned tool the chat can open, and has no
 * tab of yet, gets one in the background (never taking the column from what it shows).
 * `keepLauncher`: the pin was made from the launcher of a chat with no tab, so the launcher stays
 * the active tab (a New tab) instead of the pinned tool taking its place.
 */
export const ensurePinnedTabs = (chat: ActiveChat, keepLauncher = false): void => {
  const missing = pinnedTools().filter(
    (kind) => kindOf(kind)?.enabled(chat) === true && !sideTabsOf(chat.key).some((t) => t.kind === kind),
  );
  if (missing.length === 0) return;
  if (keepLauncher && sideTabsOf(chat.key).length === 0) openNewTab(chat.key);
  for (const kind of missing) openBackgroundTab(chat.key, kind);
};
