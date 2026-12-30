import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vite-plus/test";
import { LOGIN_REQUIRED_MESSAGE, makeMapState, mapSdkMessage } from "./map-messages.js";

/** A `system/api_retry` frame as the CLI sends it while it backs off. */
const apiRetry = (error: string, status: number | null, attempt = 1): SDKMessage =>
  ({
    type: "system",
    subtype: "api_retry",
    attempt,
    max_retries: 10,
    retry_delay_ms: 30_000,
    error_status: status,
    error,
    uuid: "00000000-0000-0000-0000-000000000001",
    session_id: "s1",
  }) as unknown as SDKMessage;

describe("api_retry frames", () => {
  it("a rate-limit or overload backoff is a heartbeat (the watchdog's activity), never a thread event", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    // The first frame of a session also reports the session id (as any frame does).
    expect(mapSdkMessage(apiRetry("rate_limit", 429), state)).toEqual([
      { type: "session", sessionId: "s1" },
      { type: "heartbeat" },
    ]);
    expect(mapSdkMessage(apiRetry("server_error", 529), state)).toEqual([{ type: "heartbeat" }]);
  });

  it("a credential refused once is renewed by the CLI; refused again, it ends the turn", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    expect(mapSdkMessage(apiRetry("authentication_failed", 401), state)).toEqual([{ type: "session", sessionId: "s1" }, { type: "heartbeat" }]);
    const out = mapSdkMessage(apiRetry("authentication_failed", 401, 2), state);
    expect(out.some((e) => e.type === "heartbeat")).toBe(false);
    expect(out).toContainEqual(expect.objectContaining({ type: "turn-failed", message: LOGIN_REQUIRED_MESSAGE }));
  });

  it("only refusals count: a retry for another reason before the first one does not", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    mapSdkMessage(apiRetry("server_error", 529, 1), state);
    expect(mapSdkMessage(apiRetry("authentication_failed", 401, 2), state)).toEqual([{ type: "heartbeat" }]);
    expect(mapSdkMessage(apiRetry("authentication_failed", 401, 3), state)).toContainEqual(expect.objectContaining({ type: "turn-failed" }));
  });

  it("an answer in between starts the count again", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    mapSdkMessage(apiRetry("authentication_failed", 401), state);
    mapSdkMessage({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } }, parent_tool_use_id: null, uuid: "u", session_id: "s1" } as unknown as SDKMessage, state);
    expect(mapSdkMessage(apiRetry("authentication_failed", 401), state)).toEqual([{ type: "heartbeat" }]);
  });
});

describe("system/init frames", () => {
  it("report the CLI's MCP servers as names and statuses only (Settings › MCP servers)", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    const init = {
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      mcp_servers: [{ name: "tracker", status: "connected", config: { env: { TOKEN: "secret" } } }, { name: "docs", status: "failed" }, { bad: 1 }],
      uuid: "00000000-0000-0000-0000-000000000002",
      session_id: "s1",
    } as unknown as SDKMessage;
    const out = mapSdkMessage(init, state);
    expect(out).toContainEqual({
      type: "mcp-status",
      servers: [
        { name: "tracker", status: "connected" },
        { name: "docs", status: "failed" },
      ],
    });
    expect(JSON.stringify(out)).not.toContain("secret");
  });
});

describe("how full the thread is", () => {
  const zero = { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const said = (input: number, parent: string | null): SDKMessage =>
    ({ type: "assistant", message: { id: `m${input}`, model: "claude-opus-5-6", content: [], usage: { ...zero, input_tokens: input, cache_read_input_tokens: 1_000, output_tokens: 10 } }, parent_tool_use_id: parent, uuid: "u", session_id: "s1" }) as unknown as SDKMessage;
  const result = (modelUsage: unknown): SDKMessage =>
    ({ type: "result", subtype: "success", duration_ms: 5, is_error: false, num_turns: 1, result: "", total_cost_usd: 0.1, usage: { ...zero, input_tokens: 5, output_tokens: 5 }, modelUsage, uuid: "u", session_id: "s1" }) as unknown as SDKMessage;
  const row = { inputTokens: 5, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.1, contextWindow: 200_000, maxOutputTokens: 1 };
  const usageOf = (modelUsage: unknown) => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    // The last request of the main agent counts, not the sum, nor a subagent's.
    for (const m of [said(100, null), said(500, null), said(9_000, "tool")]) mapSdkMessage(m, state);
    return mapSdkMessage(result(modelUsage), state).find((e) => e.type === "usage");
  };

  it("is the last main request against the model's window", () => {
    expect(usageOf({ "claude-opus-5-6[1m]": { ...row, contextWindow: 1_000_000 } })).toMatchObject({ contextTokens: 1_510, contextWindow: 1_000_000 });
    expect(usageOf({ opus: { ...row, canonicalModel: "claude-opus-5-6" } })).toMatchObject({ contextTokens: 1_510, contextWindow: 200_000 });
  });

  it("is left out when the window is not known", () => {
    expect(usageOf({ other: row })).not.toHaveProperty("contextTokens");
  });
});

describe("a host the sandbox refused", () => {
  const bash = (stderr: string): SDKMessage =>
    ({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "out", is_error: false }] },
      parent_tool_use_id: null,
      tool_use_result: { stdout: "out", stderr, interrupted: false },
      session_id: "s1",
    }) as unknown as SDKMessage;

  it("is reported after the call's own result, which stays as it was", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    const blocked = "<sandbox_violations>\ndeny network-outbound a.dev:443 (host is not on the allow list)\n</sandbox_violations>";
    const result = { type: "tool-result", toolCallId: "t1", output: "out", isError: false };
    expect(mapSdkMessage(bash(blocked), state).slice(-2)).toMatchObject([result, { type: "network-blocked", hosts: ["a.dev"] }]);
    expect(mapSdkMessage(bash(""), state)).toMatchObject([result]);
  });
});
