import { expect, test } from "vite-plus/test";
import { maskSecrets } from "../kanban/diff-gates.js";
import { IMPORTED_TOOL_RESULT_MAX_BYTES, mapHistory, unsupportedEntryText } from "./history.js";
import type { SessionMessage } from "./worker.js";

/** Agent import (spec §4): an outside session's messages become the chat's own events, masked. */

/** Fake keys, built so no literal in the source matches the secret patterns. */
const KEY = "sk-" + "ant-" + "api03-" + "A".repeat(28);
const AWS = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
const AT = "2026-12-06T10:00:00.000Z";
const opts = { model: "default", fallbackAt: AT };

const user = (uuid: string, content: unknown, parent: string | null = null): SessionMessage => ({
  type: "user",
  uuid,
  session_id: "s",
  message: { role: "user", content },
  parent_tool_use_id: parent,
  timestamp: AT,
});
const assistant = (uuid: string, content: unknown[], parent: string | null = null): SessionMessage => ({
  type: "assistant",
  uuid,
  session_id: "s",
  message: { id: `msg-${uuid}`, role: "assistant", content },
  parent_tool_use_id: parent,
});

test("maskSecrets replaces every secret by its masked form and counts them once", () => {
  expect(maskSecrets("nothing here")).toEqual({ text: "nothing here", count: 0 });
  const r = maskSecrets(`a ${KEY} b ${AWS}`);
  expect(r.count).toBe(2);
  expect(r.text).toBe("a sk-a… b AKIA…");
  expect(r.text).not.toContain(KEY);
});

test("a prompt starts a turn; text, thinking, tool calls and results follow; each turn completes", () => {
  const { turns, masked } = mapHistory(
    [
      user("u1", "Fix the bug"),
      assistant("a1", [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "Looking." },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
      ]),
      user("u2", [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a.txt" }], is_error: false }]),
      assistant("a2", [{ type: "text", text: "Done." }]),
      user("u3", [{ type: "text", text: "Thanks" }]),
    ],
    opts,
  );
  expect(masked).toBe(0);
  expect(turns.map((t) => t.turnId)).toEqual(["imported-u1", "imported-u3"]);
  expect(turns[0]?.at).toBe(AT);
  expect(turns[0]?.bodies.map((b) => b.type)).toEqual([
    "user-message",
    "turn-started",
    "reasoning-delta",
    "text-delta",
    "tool-call",
    "tool-result",
    "text-delta",
    "turn-completed",
  ]);
  expect(turns[0]?.bodies[0]).toEqual({ type: "user-message", text: "Fix the bug" });
  expect(turns[0]?.bodies[1]).toEqual({ type: "turn-started", agent: "claude", model: "default", permissionMode: "auto" });
  expect(turns[0]?.bodies[3]).toEqual({ type: "text-delta", partId: "a1:1", text: "Looking." });
  expect(turns[0]?.bodies[4]).toEqual({ type: "tool-call", toolCallId: "t1", name: "Bash", input: { command: "ls" } });
  expect(turns[0]?.bodies[5]).toEqual({ type: "tool-result", toolCallId: "t1", output: "a.txt", isError: false });
  expect(turns[1]?.bodies).toEqual([
    { type: "user-message", text: "Thanks" },
    { type: "turn-started", agent: "claude", model: "default", permissionMode: "auto" },
    { type: "turn-completed" },
  ]);
});

test("secrets are masked in prompts, replies, tool inputs and results, and counted", () => {
  const { turns, masked } = mapHistory(
    [
      user("u1", `use ${KEY}`),
      assistant("a1", [
        { type: "text", text: `ok ${KEY}` },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: `export K=${KEY}`, nested: [KEY] } },
      ]),
      user("u2", [{ type: "tool_result", tool_use_id: "t1", content: KEY }]),
    ],
    opts,
  );
  expect(masked).toBe(5);
  expect(JSON.stringify(turns)).not.toContain(KEY);
  expect(JSON.stringify(turns)).toContain("sk-a…");
});

/** A fake PEM block, built from pieces so no line of the source matches the secret patterns. */
const PEM_BODY = ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ", "AAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQAAACBf", "QyNTUxOQAAACBfZmFrZWtleWZha2VrZXlmYWtla2V5"];
const pemLine = (edge: "BEGIN" | "END") => `-----${edge} ` + "OPENSSH PRIVATE" + " KEY-----";

test("a private key read in a tool result is masked whole, header to END line, not just its header", () => {
  const pem = [pemLine("BEGIN"), ...PEM_BODY, pemLine("END")].join("\n");
  const { turns, masked } = mapHistory(
    [
      user("u1", "show my key"),
      assistant("a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat ~/.ssh/id_ed25519" } }]),
      user("u2", [{ type: "tool_result", tool_use_id: "t1", content: `before\n${pem}\nafter` }]),
    ],
    opts,
  );
  expect(masked).toBe(1);
  const result = turns[0]?.bodies.find((b) => b.type === "tool-result");
  expect(result?.type === "tool-result" && result.output).toBe("before\n----…\nafter");
  const stored = JSON.stringify(turns);
  for (const line of PEM_BODY) expect(stored).not.toContain(line);
  expect(stored).not.toContain("PRIVATE KEY");
});

test("a private key cut off before its END line is masked to the end of the text", () => {
  const r = maskSecrets(["key:", pemLine("BEGIN"), ...PEM_BODY].join("\n"));
  expect(r).toEqual({ text: "key:\n----…", count: 1 });
  // Two keys in one text are two secrets, each masked whole.
  const two = [pemLine("BEGIN"), PEM_BODY[0], pemLine("END"), "mid", pemLine("BEGIN"), PEM_BODY[1], pemLine("END")].join("\n");
  expect(maskSecrets(two)).toEqual({ text: "----…\nmid\n----…", count: 2 });
});

test("a subagent's steps carry their parent tool call; its prompt starts no turn", () => {
  const { turns } = mapHistory(
    [
      user("u1", "go"),
      assistant("a1", [{ type: "tool_use", id: "task1", name: "Agent", input: {} }]),
      user("s1", "subagent prompt", "task1"),
      assistant("s2", [{ type: "text", text: "inner" }], "task1"),
    ],
    opts,
  );
  expect(turns).toHaveLength(1);
  expect(turns[0]?.bodies).toContainEqual({ type: "text-delta", partId: "s2:0", text: "inner", parentToolCallId: "task1" });
});

test("unknown blocks become a notice, never dropped; history that starts mid-turn opens a turn without a prompt", () => {
  const { turns } = mapHistory([assistant("a1", [{ type: "server_tool_use", id: "x" }, { type: "redacted_thinking", data: "" }])], opts);
  expect(turns).toHaveLength(1);
  expect(turns[0]?.bodies).toEqual([
    { type: "turn-started", agent: "claude", model: "default", permissionMode: "auto" },
    { type: "notice", text: unsupportedEntryText("server_tool_use") },
    { type: "turn-completed" },
  ]);
  const withImage = mapHistory([user("u1", [{ type: "text", text: "see" }, { type: "image", source: {} }])], opts);
  expect(withImage.turns[0]?.bodies).toContainEqual({ type: "notice", text: unsupportedEntryText("image") });
});

test("a long tool result is capped like a live turn's", () => {
  const { turns } = mapHistory(
    [user("u1", "go"), user("u2", [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(IMPORTED_TOOL_RESULT_MAX_BYTES * 2) }])],
    opts,
  );
  const result = turns[0]?.bodies.find((b) => b.type === "tool-result");
  expect(result?.type === "tool-result" && new TextEncoder().encode(result.output).byteLength).toBeLessThanOrEqual(IMPORTED_TOOL_RESULT_MAX_BYTES);
  expect(result?.type === "tool-result" && result.output.endsWith("(truncated)")).toBe(true);
});
