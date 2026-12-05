import type { AgentEvent } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { storesAfter } from "./coalesce.js";

/** C1 §8: usage is recorded after Stop; nothing else is, and nothing after the terminal. */

const usage = {
  type: "usage",
  inputTokens: 10,
  outputTokens: 5,
  costUsd: 0.01,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  model: "claude-sonnet-4-6",
} as AgentEvent;
const text = { type: "text-delta", partId: "p1", text: "after stop" } as AgentEvent;

test("a running turn stores every event", () => {
  expect(storesAfter(text, { stopped: false, terminal: false })).toBe(true);
  expect(storesAfter(usage, { stopped: false, terminal: false })).toBe(true);
});

test("after Stop only the interrupt's usage is stored", () => {
  expect(storesAfter(usage, { stopped: true, terminal: false })).toBe(true);
  expect(storesAfter(text, { stopped: true, terminal: false })).toBe(false);
});

test("after the terminal nothing is stored, usage included", () => {
  expect(storesAfter(usage, { stopped: false, terminal: true })).toBe(false);
  expect(storesAfter(usage, { stopped: true, terminal: true })).toBe(false);
});
