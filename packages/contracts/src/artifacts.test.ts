import { expect, test } from "vite-plus/test";
import { ARTIFACT_PUBLISH_TOOL, artifactMarker, artifactOfToolCall, artifactOfToolResult } from "./artifacts.js";
import { sideRevealShow, sideRevealToolOf } from "./side-reveal.js";

const ref = { id: "0b8f6c1e-1111-4222-8333-444455556666", version: 3 };
const text = `${artifactMarker(ref)} Published "Slow tests", version 3.`;

test("a publish result names its artifact at its start, nowhere else", () => {
  expect(artifactOfToolResult(text)).toEqual(ref);
  expect(artifactOfToolResult(`\n${text}`)).toEqual(ref);
  expect(artifactOfToolResult(`The page says ${text}`)).toBeNull();
  expect(artifactOfToolResult("")).toBeNull();
});

test("the call is known by its name, or by its result from an agent that names no tool (Muse)", () => {
  expect(artifactOfToolCall(ARTIFACT_PUBLISH_TOOL, text, false)).toEqual(ref);
  expect(artifactOfToolCall("Tool", text, false)).toEqual(ref);
  expect(artifactOfToolCall("Tool", JSON.stringify({ content: [{ type: "text", text }] }), false)).toEqual(ref);
  // Another tool that quotes a publish (a chat read back) is not one.
  expect(artifactOfToolCall("mcp__aftermath-threads__thread_read", text, false)).toBeNull();
  expect(artifactOfToolCall(ARTIFACT_PUBLISH_TOOL, text, true)).toBeNull();
  expect(artifactOfToolCall(ARTIFACT_PUBLISH_TOOL, null, false), "still running").toBeNull();
});

test("a publish opens the side panel by itself, unless the agent says not to", () => {
  const tool = sideRevealToolOf(ARTIFACT_PUBLISH_TOOL)!;
  expect(tool.kind).toBe("artifacts");
  expect(sideRevealShow(tool, {})).toBe(true);
  expect(sideRevealShow(tool, { show: false })).toBe(false);
});
