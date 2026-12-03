/*
 * What voice commands can act on, registered by the parts of the app that own it, so the command
 * runner reaches them without importing them (and without import cycles): each chat panel's
 * composer, each thread's pending approvals, and the dock's own shortcut actions.
 */

/** A composer's actions, read fresh at the moment a command runs. */
export interface PanelVoiceActions {
  /** The thread it writes to; `null` for a draft. */
  readonly threadId: string | null;
  /** A turn is running (a send is queued, Stop applies). */
  readonly running: boolean;
  /** Text or attachments are there to send, and nothing blocks the send. */
  readonly canSend: boolean;
  readonly hasText: boolean;
  /** The input's text (a waiting send checks it is still what was there when "send" was said). */
  readonly text: string;
  send(): void;
  stop(): void;
  /** Empties the input; returns what puts the text back. */
  clear(): () => void;
}

const panels = new Map<string, () => PanelVoiceActions | null>();

/** Registers the composer of `panelId`; returns its remover. */
export const registerPanelVoice = (panelId: string, actions: () => PanelVoiceActions | null): (() => void) => {
  panels.set(panelId, actions);
  return () => {
    if (panels.get(panelId) === actions) panels.delete(panelId);
  };
};

export const panelVoice = (panelId: string | null): PanelVoiceActions | null =>
  panelId === null ? null : (panels.get(panelId)?.() ?? null);

/** Each thread's unanswered approval requests, oldest first (the pinned tray's list). */
const approvals = new Map<string, readonly string[]>();

export const setPendingApprovals = (threadId: string, requestIds: readonly string[]): void => {
  if (requestIds.length === 0) approvals.delete(threadId);
  else approvals.set(threadId, requestIds);
};

export const pendingApprovalsOf = (threadId: string | null): readonly string[] =>
  threadId === null ? [] : (approvals.get(threadId) ?? []);

/** The dock's shortcut actions a command may run, exactly as their keys do. */
export type DockCommand = "new-tab" | "board" | "settings" | "terminal" | "usage" | "toggle-sidebar";

let dockRunner: ((command: DockCommand) => void) | null = null;

export const setDockRunner = (run: ((command: DockCommand) => void) | null): void => {
  dockRunner = run;
};

/** Runs `command` as its key would; `false` when no dock is mounted. */
export const runDock = (command: DockCommand): boolean => {
  if (dockRunner === null) return false;
  dockRunner(command);
  return true;
};
