import type { Machine, McpServersList } from "@aftermath/contracts";

/*
 * The status bar's words and counts (design docs/design/ui-v2/StatusBar.dc.html). Every number is
 * read from a source the app already has; nothing here is stored.
 */

export const USAGE_HINT = "Claude usage this 5-hour window";
export const REFRESH_HINT = "Refresh";
export const KEEP_AWAKE_HINT = "Keep this Mac awake while agents run";
export const SHORTCUTS_HINT = "Keyboard shortcuts";

/** The 5-hour window's used share, `87%`; `—` before any reading (or once its reset has passed). */
export const usedPercent = (left: number | null | undefined): string => (left === null || left === undefined ? "—" : `${100 - left}%`);

/** Settings › Sandbox's path warnings (`sandboxPathIssues`): the entries that carry an issue. */
export const sandboxWarnings = (issues: ReadonlyArray<string | null> | undefined): number =>
  issues === undefined ? 0 : issues.filter((i) => i !== null).length;

export const sandboxHint = (n: number): string => `Sandbox: ${n} warning${n === 1 ? "" : "s"}`;

/** The keep-awake tooltip: the Power setting's mode, then what the Mac is doing now when known. */
export const keepAwakeHint = (modeLabel: string | undefined, keepingAwake: boolean | undefined): string =>
  [KEEP_AWAKE_HINT, modeLabel, keepingAwake === undefined ? undefined : keepingAwake ? "Awake now" : "Not now"]
    .filter((s): s is string => s !== undefined)
    .join(" · ");

/**
 * MCP servers a chat last saw connected, over every project's list (Settings › MCP servers): one
 * per name, since the same server (a user-wide one) shows in every project.
 */
export const connectedMcpServers = (lists: ReadonlyArray<McpServersList>): number => {
  const names = new Set<string>();
  for (const l of lists) for (const s of [...l.configured, ...l.managed]) if (s.status === "connected") names.add(s.name);
  return names.size;
};

/** Machines with a turn or a card run going (`working`); `waiting` is the bell's, not busy. */
export const busyMachines = (machines: ReadonlyArray<Pick<Machine, "state">>): number =>
  machines.filter((m) => m.state === "working").length;

export const terminalsHint = (n: number): string => `Terminal sessions: ${n}`;
export const mcpHint = (n: number): string => `MCP servers connected: ${n}`;
export const machinesHint = (n: number): string => `Machines busy: ${n}`;
