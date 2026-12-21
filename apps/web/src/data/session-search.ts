import type { SearchSessionsRequest, SearchSessionsResult, SessionIndexStatus } from "@aftermath/contracts";
import { call } from "./connection";

/*
 * Agent session search (card 2026-12-14): the opt-in, the index's status and the search itself.
 * Every call goes to this Mac's own server: indexed text never leaves it.
 */

export const SESSION_SEARCH_TITLE = "Search every agent session";
export const SESSION_SEARCH_LEAD = "Find any past conversation by what was said in it, then pick up where the agent left off.";
export const SESSION_SEARCH_AGENTS_COPY = "Your agents can search it too. Ask one to “find the session where we fixed the login timeout.”";
export const SESSION_SEARCH_SETTINGS_COPY = "Change or turn it off anytime in Settings → Agent Session Search.";
export const SESSION_SEARCH_ENABLE = "Enable session search";
export const SESSION_SEARCH_SAVE_FAILED = "Could not save the change. Try again.";

/** Turns outside-session indexing on or off; either answer marks the one-time dialog as answered. */
export const setSessionSearchEnabled = async (enabled: boolean): Promise<boolean> => {
  const r = await call((c) => c.UpdateSettings({ sessionSearch: { enabled, asked: true } }));
  return r.ok;
};

export const sessionIndexStatus = async (): Promise<SessionIndexStatus | null> => {
  const r = await call((c) => c.GetSessionIndexStatus({}));
  return r.ok ? r.value : null;
};

export const refreshSessionIndex = async (): Promise<SessionIndexStatus | null> => {
  const r = await call((c) => c.RefreshSessionIndex({}));
  return r.ok ? r.value : null;
};

export const clearSessionIndex = async (): Promise<SessionIndexStatus | null> => {
  const r = await call((c) => c.ClearSessionIndex({}));
  return r.ok ? r.value : null;
};

/** "12 outside sessions indexed (indexing…)." */
export const indexedCopy = (status: SessionIndexStatus): string => {
  const n = status.claudeCodeSessions + status.codexSessions;
  return `${n} outside ${n === 1 ? "session" : "sessions"} indexed${status.refreshing ? " (indexing…)" : ""}.`;
};

/**
 * The index is still changing: a refresh runs, or an opt-out's delete (done by the server after
 * the setting is saved) has not landed yet.
 */
export const indexSettling = (status: SessionIndexStatus): boolean =>
  status.refreshing || (!status.enabled && status.claudeCodeSessions + status.codexSessions > 0);

export const STATUS_POLL_MS = 1_000;
/** A watch gives up after this many reads (a refresh of a big history may take longer: Refresh again). */
const STATUS_POLL_MAX = 120;

/**
 * Reads the index status now and again every second while it is settling; `onStatus` gets each
 * read, `onSettled` the first settled one. Returns the cancel.
 */
export const watchSessionIndex = (
  onStatus: (status: SessionIndexStatus) => void,
  onSettled?: (status: SessionIndexStatus) => void,
): (() => void) => {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = (n: number): void => {
    void sessionIndexStatus().then((status) => {
      if (!alive) return;
      if (status !== null) onStatus(status);
      if (status !== null && !indexSettling(status)) {
        onSettled?.(status);
        return;
      }
      if (n + 1 < STATUS_POLL_MAX) timer = setTimeout(() => tick(n + 1), STATUS_POLL_MS);
    });
  };
  tick(0);
  return () => {
    alive = false;
    if (timer !== undefined) clearTimeout(timer);
  };
};

export const searchSessions = async (req: SearchSessionsRequest): Promise<SearchSessionsResult | null> => {
  const r = await call((c) => c.SearchSessions(req));
  return r.ok ? r.value : null;
};

/** "3d", "1w": the panel's compact age. */
export const compactAge = (atMs: number | null, now: number): string => {
  if (atMs === null) return "";
  const minutes = Math.floor(Math.max(0, now - atMs) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 365) return `${Math.floor(days / 7)}w`;
  return `${Math.floor(days / 365)}y`;
};

/** "1 msg", "64 msgs". */
export const messagesCopy = (n: number): string => `${n} ${n === 1 ? "msg" : "msgs"}`;
