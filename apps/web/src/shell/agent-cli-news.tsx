import { useEffect } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { useAppSettings } from "@/data/accounts";
import { refreshAgents } from "@/data/store";
import { isRemoteWindow } from "@/remote/remote-config";

/** What this window already said failed: a reload or the next day's try does not repeat it. */
const SAID_KEY = "aftermath:agent-cli-failed";

/** The agent CLIs' updates, app-wide: new models reach the pickers, and a failed update is said once. Draws nothing. */
export function AgentCliNews() {
  const status = useAppSettings()?.agentCliStatus;
  const revision = status?.modelsRevision ?? 0;
  useEffect(() => {
    if (revision > 0) void refreshAgents();
  }, [revision]);
  const failed = (status?.clis ?? [])
    .filter((c) => c.state === "failed")
    .map((c) => c.label)
    .join(" and ");
  useEffect(() => {
    if (failed === "" || isRemoteWindow() || sessionStorage.getItem(SAID_KEY) === failed) return;
    sessionStorage.setItem(SAID_KEY, failed);
    pushNoticeToast(`Couldn't update ${failed}. See Settings › Accounts.`);
  }, [failed]);
  return null;
}
