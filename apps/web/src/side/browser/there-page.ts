import { urlAllowed } from "@aftermath/contracts";
import { appSettingsNow } from "@/data/accounts";
import { getThreadMeta } from "@/data/store";
import { isRemoteWindow } from "@/remote/remote-config";

/*
 * Pages of a thread that works on another machine. Its agent's browser is a headless one there, which
 * nobody sees, and `localhost` in what it writes is that machine: this Mac opens the same page in the
 * thread's own Browser tab, whose `localhost` is that machine too (the desktop's `away-session.ts`).
 */

export const worksThere = (threadId: string | null): boolean =>
  threadId !== null && !isRemoteWindow() && getThreadMeta(threadId)?.move?.state === "moved";

const LOOPBACK = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])$/;

/** Whether `url` is a page on that machine itself. */
export const isPageThere = (url: string): boolean => {
  try {
    const { protocol, hostname } = new URL(url);
    return /^https?:$/.test(protocol) && LOOPBACK.test(hostname);
  } catch {
    return false;
  }
};

/** Whether a page the agent opened there opens in this Mac's Browser tab too: this Mac's own browser settings hold. */
export const opensHere = (url: string): boolean => {
  const settings = appSettingsNow()?.browser;
  return settings !== undefined && settings.claudeUsesBrowser && /^https?:/i.test(url) && urlAllowed(url, settings.agentAllowlist);
};
