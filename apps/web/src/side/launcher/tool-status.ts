import type { DevicePlatform } from "@aftermath/contracts";
import { formatCost, formatTokens } from "@/usage/format";

/*
 * The launcher's status words: a short note at the right of a tool's row, read from the thread's
 * real state. `live` puts the dot before it, only while something runs. A tool with nothing to
 * tell says nothing.
 */

export interface ToolStatus {
  readonly text: string;
  readonly live: boolean;
}

/** Nothing to tell: the row shows the tool alone. */
export const QUIET: ToolStatus = { text: "", live: false };

const still = (text: string): ToolStatus => ({ text, live: false });
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Terminal: the chat's running shells in the column, and the shell they run. */
export const terminalStatus = (sessions: number, shell: string | null): ToolStatus =>
  sessions <= 0
    ? QUIET
    : { text: `${plural(sessions, "session", "sessions")}${shell === null || shell === "" ? "" : ` · ${shell}`}`, live: true };

/** What a device of `platform` runs as on this Mac. */
export const deviceKindOf = (platform: DevicePlatform): string => (platform === "ios" ? "Simulator" : "Emulator");

/** Device: the chat's device (its name and kind); live while its picture streams. */
export const deviceStatus = (device: { readonly name: string; readonly platform: DevicePlatform; readonly live: boolean } | null): ToolStatus =>
  device === null ? QUIET : { text: `${device.name} · ${deviceKindOf(device.platform)}`, live: device.live };

/** Tasks: the agent's running tasks, else how far the list got, else none. */
export const tasksStatus = (list: { readonly running: number; readonly done: number; readonly total: number } | null): ToolStatus => {
  if (list === null || list.total === 0) return QUIET;
  if (list.running > 0) return { text: `${list.running} running`, live: true };
  return still(`${list.done} of ${list.total} done`);
};

/** A page's host as the card shows it (`localhost:5173`); the text itself when it is no URL. */
export const hostOf = (url: string): string => {
  try {
    const u = new URL(url);
    return u.host === "" ? url : u.host;
  } catch {
    return url;
  }
};

const BLANK_PAGES = new Set(["", "about:blank"]);

/** Browser: the chat's current page's host. */
export const browserStatus = (url: string | null): ToolStatus =>
  url === null || BLANK_PAGES.has(url) ? QUIET : still(hostOf(url));

/** Editor: the files open in the chat's Editor tabs. */
export const editorStatus = (files: number): ToolStatus =>
  files <= 0 ? QUIET : still(`${plural(files, "file", "files")} open`);

/** Changes: the checkout's changed files. */
export const changesStatus = (totals: { readonly files: number } | null): ToolStatus =>
  totals === null || totals.files === 0 ? QUIET : still(plural(totals.files, "file", "files"));

/** Artifacts: how many the project holds. */
export const artifactsStatus = (count: number): ToolStatus => still(count === 0 ? "No artifacts yet" : plural(count, "artifact", "artifacts"));

/** Metrics: what the thread has cost so far (its tokens while the price is not known). */
export const metricsStatus = (usage: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd: number | null; readonly partial: boolean } | null): ToolStatus => {
  const tokens = usage === null ? 0 : usage.inputTokens + usage.outputTokens;
  if (usage === null || tokens === 0) return QUIET;
  return still(usage.costUsd === null ? `${formatTokens(tokens)} tokens` : formatCost(usage.costUsd, usage.partial));
};
