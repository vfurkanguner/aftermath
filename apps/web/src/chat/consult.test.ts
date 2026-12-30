import { describe, expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { consultOf } from "./consult";
import { liveCall } from "./segments";
import type { ToolPart } from "./steps";

const ask = (name: string, input: unknown, output: string | null, isError = false): ToolPart => ({ kind: "tool", toolCallId: "c", name: `mcp__aftermath-consult__${name}`, input, output, isError });
const reply = { provider: "codex", model: "gpt-5.5", durationMs: 14_000, answer: "Not always." };

describe("one agent asking another", () => {
  test("says whom and what while it waits, then the answer", () => {
    const input = { agent: "codex", question: "Does it end?" };
    expect(consultOf(ask("agent_consult", input, null))).toMatchObject({ agent: "codex", question: "Does it end?", state: "asking", answer: null });
    expect(consultOf(ask("agent_consult", input, JSON.stringify(reply)))).toMatchObject({ state: "answered", answer: "Not always.", model: "gpt-5.5", durationMs: 14_000, partial: false });
    // As an MCP content list, and cut short.
    const wrapped = JSON.stringify([{ type: "text", text: JSON.stringify({ ...reply, incomplete: "stopped" }) }]);
    expect(consultOf(ask("agent_consult", { ...input, agent: "other" }, wrapped))).toMatchObject({ agent: "codex", state: "answered", partial: true });
  });
  test("a long answer cut on the way is still an answer, up to the cut", () => {
    const long = { ...reply, answer: `First "line".\nThen ${"more ".repeat(50)}` };
    for (const whole of [JSON.stringify(long), JSON.stringify([{ type: "text", text: JSON.stringify(long) }])]) {
      const consult = consultOf(ask("agent_consult", { agent: "codex", question: "q" }, `${whole.slice(0, 180)}\n…`));
      expect(consult).toMatchObject({ agent: "codex", state: "answered", partial: true });
      expect(consult?.answer).toMatch(/^First "line"\.\nThen more/);
    }
  });
  test("a thread's own agent answers, by the thread's title", () => {
    const part = ask("peer_ask", { threadId: "t1", question: "q" }, JSON.stringify({ ...reply, targetTitle: "Thread list" }));
    expect(consultOf(part)).toMatchObject({ threadId: "t1", threadTitle: "Thread list", agent: "codex" });
  });
  test("tells no answer in time from not allowed and from anything else", () => {
    const failed = (text: string) => consultOf(ask("agent_consult", { agent: "antigravity", question: "q" }, text, true))?.state;
    expect(failed("Consultation with Antigravity timed out after 90s.")).toBe("late");
    expect(failed("Denied by the user.")).toBe("denied");
    expect(failed("No account.")).toBe("failed");
  });
  test("is no other call, and keeps its row while it runs", () => {
    expect(consultOf(ask("peer_list", {}, "{}"))).toBeNull();
    expect(liveCall([ask("agent_consult", { agent: "codex", question: "q" }, null)] as PartView[])).toBeNull();
  });
});
