import { ARTIFACTS_SERVER_NAME, NOTES_SERVER_NAME } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";
import type { StepTone } from "@/components/ui/step-mark";

/*
 * A turn's step marks (UI 15): the icon says what kind of tool call it is (a command, an edit, a
 * read, a search, the board), the tone how it is going, with the same colours as the card drawer's
 * activity timeline (`components/ui/step-mark.tsx`): running violet, done green, failed red, a
 * call the turn's end cut off grey.
 */

export type StepState = "running" | "done" | "error" | "stopped";

const TOOL_ICON: Readonly<Record<string, IconName>> = {
  Bash: "terminal",
  BashOutput: "terminal",
  KillShell: "stop",
  Read: "fileText",
  NotebookRead: "fileText",
  Write: "fileAdd",
  Edit: "fileEdit",
  MultiEdit: "fileEdit",
  NotebookEdit: "fileEdit",
  Grep: "search",
  Glob: "search",
  LS: "folder",
  WebFetch: "web",
  WebSearch: "web",
  Agent: "agent",
  Task: "agent",
  TodoWrite: "tasks",
  Skill: "tip",
  AskUserQuestion: "ask",
  ExitPlanMode: "plan",
};

/** The icon of a tool call, by its tool's name (the board's own tools get the board's). */
export const toolIcon = (name: string): IconName => {
  const known = TOOL_ICON[name];
  if (known !== undefined) return known;
  if (/^mcp__aftermath[-_]board__/.test(name)) return "board";
  if (name.startsWith(`mcp__${ARTIFACTS_SERVER_NAME}__`)) return "artifact";
  if (name.startsWith(`mcp__${NOTES_SERVER_NAME}__`)) return "note";
  if (name.startsWith("mcp__")) return "mcp";
  return "tool";
};

export const STEP_STATE_TONE: Readonly<Record<StepState, StepTone>> = {
  running: "running",
  done: "success",
  error: "danger",
  stopped: "neutral",
};
