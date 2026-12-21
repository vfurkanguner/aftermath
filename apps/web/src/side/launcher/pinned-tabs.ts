import type { ActiveChat } from "@/dock/dock-store";
import { kindOf } from "../side-kinds";
import { openBackgroundTab, openNewTab, sideTabsOf } from "../side-tabs-store";
import { pinnedTools } from "./pin-store";

/*
 * A pinned tool keeps a tab in the chat's strip: each pinned tool the chat can open, and has no
 * tab of yet, gets one in the background (never taking the column from what it shows).
 * A chat with no tab shows the launcher, so a New tab opens first and stays the active one:
 * the pinned tool never takes the launcher's place (nor mounts, e.g. a Terminal's PTY, unasked).
 */
export const ensurePinnedTabs = (chat: ActiveChat): void => {
  const missing = pinnedTools().filter(
    (kind) => kindOf(kind)?.enabled(chat) === true && !sideTabsOf(chat.key).some((t) => t.kind === kind),
  );
  if (missing.length === 0) return;
  if (sideTabsOf(chat.key).length === 0) openNewTab(chat.key);
  for (const kind of missing) openBackgroundTab(chat.key, kind);
};
