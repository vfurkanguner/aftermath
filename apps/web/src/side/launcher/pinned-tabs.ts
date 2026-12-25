import type { ActiveChat } from "@/dock/dock-store";
import { kindOf } from "../side-kinds";
import { openBackgroundTab, openNewTab, panelTabs } from "../side-tabs-store";
import { pinnedTools } from "./pin-store";

/*
 * A pinned tool keeps a tab in the strip: each pinned tool the chat in front can open, and the
 * column has no tab of yet, gets one in the background (never taking the column from what it shows).
 * An empty column shows the launcher, so a New tab opens first and stays the active one:
 * the pinned tool never takes the launcher's place (nor mounts, e.g. a Terminal's PTY, unasked).
 */
export const ensurePinnedTabs = (chat: ActiveChat): void => {
  const missing = pinnedTools().filter(
    (kind) => kindOf(kind)?.enabled(chat) === true && !panelTabs().tabs.some((t) => t.kind === kind),
  );
  if (missing.length === 0) return;
  if (panelTabs().tabs.length === 0) openNewTab(chat.key);
  for (const kind of missing) openBackgroundTab(chat.key, kind);
};
