import { expect, it } from "vite-plus/test";
import { gateAllHook } from "./index.js";

const answer = async (tool: string, event = "PreToolUse") => {
  const out = (await gateAllHook({ hook_event_name: event, tool_name: tool, tool_input: {} } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
  return out.hookSpecificOutput?.permissionDecision;
};

it("a bot's turn: whatever is not read-only goes to the gate, past what the settings allow", async () => {
  expect(await Promise.all(["Bash", "Write", "WebFetch", "mcp__other__send"].map((t) => answer(t)))).toEqual(["ask", "ask", "ask", "ask"]);
  expect(await answer("Read")).toBeUndefined();
  expect(await answer("Bash", "PostToolUse")).toBeUndefined();
});
