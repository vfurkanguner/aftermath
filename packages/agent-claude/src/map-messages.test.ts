import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vite-plus/test";
import { LOGIN_REQUIRED_MESSAGE, makeMapState, mapSdkMessage } from "./map-messages.js";

/** A `system/api_retry` frame as the CLI sends it while it backs off. */
const apiRetry = (error: string, status: number | null): SDKMessage =>
  ({
    type: "system",
    subtype: "api_retry",
    attempt: 1,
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

  it("a rejected credential still ends the turn (no heartbeat)", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    const out = mapSdkMessage(apiRetry("authentication_failed", 401), state);
    expect(out.some((e) => e.type === "heartbeat")).toBe(false);
    expect(out).toContainEqual(expect.objectContaining({ type: "turn-failed", message: LOGIN_REQUIRED_MESSAGE }));
  });
});
