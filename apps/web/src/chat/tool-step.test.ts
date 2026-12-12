import { describe, expect, test } from "vite-plus/test";
import { isIconName } from "@/components/ui/icon";
import { STEP_STATE_TONE, toolIcon } from "./tool-step";

describe("tool-step (UI 15)", () => {
  test("each tool call gets the icon of its kind", () => {
    expect(toolIcon("Bash")).toBe("terminal");
    expect(toolIcon("Edit")).toBe("fileEdit");
    expect(toolIcon("Read")).toBe("fileText");
    expect(toolIcon("Grep")).toBe("search");
    expect(toolIcon("mcp__aftermath-board__board_move_card")).toBe("board");
    expect(toolIcon("mcp__other__thing")).toBe("mcp");
    expect(toolIcon("SomethingNew")).toBe("tool");
  });

  test("every icon it can give is a real icon", () => {
    for (const name of ["Bash", "BashOutput", "KillShell", "Read", "NotebookRead", "Write", "Edit", "MultiEdit", "NotebookEdit", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Agent", "Task", "TodoWrite", "Skill", "AskUserQuestion", "ExitPlanMode"]) {
      expect(isIconName(toolIcon(name)), name).toBe(true);
    }
  });

  test("a step's state takes the timeline's tones: running, success, danger, neutral", () => {
    expect(STEP_STATE_TONE).toEqual({ running: "running", done: "success", error: "danger", stopped: "neutral" });
  });
});
