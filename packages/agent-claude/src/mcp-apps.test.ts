import type { AgentEvent } from "@aftermath/contracts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vite-plus/test";
import { type AppQuery, makeAppTracker } from "./mcp-apps.js";

const status = [
  {
    name: "weather.app",
    status: "connected" as const,
    config: { type: "stdio", command: "node", args: ["w.js"], env: { KEY: "secret" } },
    tools: [
      { name: "forecast", description: "Forecast", _meta: { ui: { resourceUri: "ui://weather/view" } } },
      { name: "plain" },
    ],
  },
];

const fakeQuery = (calls: string[]): AppQuery => ({
  mcpServerStatus: async () => {
    calls.push("status");
    return status as never;
  },
  readMcpResource: async (server, uri) => {
    calls.push(`read ${server} ${uri}`);
    return {
      contents: [
        {
          uri,
          mimeType: "text/html;profile=mcp-app",
          text: "<p>hi</p>",
          _meta: { ui: { csp: { connectDomains: ["https://api.weather.test", "bad value"] }, prefersBorder: false } },
        },
      ],
    };
  },
});

const call = (name: string, id = "t1"): AgentEvent => ({ type: "tool-call", toolCallId: id, name, input: { city: "Oslo" } });
const none = { type: "system" } as unknown as SDKMessage;

describe("app tracker", () => {
  it("adds the view after a view-bearing call and the result before its tool-result", async () => {
    const calls: string[] = [];
    const apps = makeAppTracker(() => fakeQuery(calls));
    const first = [call("mcp__weather_app__forecast")];
    expect(apps.concerns(first)).toBe(true);
    const out = await apps.expand(first, none);
    expect(out.map((e) => e.type)).toEqual(["tool-call", "mcp-app-view"]);
    const view = out[1] as Extract<AgentEvent, { type: "mcp-app-view" }>;
    expect(view.server).toBe("weather.app");
    expect(view.html).toBe("<p>hi</p>");
    expect(view.csp).toEqual({ connectDomains: ["https://api.weather.test"] });
    expect(view.prefersBorder).toBe(false);
    expect(view.connection).toEqual({ type: "stdio", command: "node", args: ["w.js"], env: { KEY: "secret" } });
    expect(calls).toEqual(["status", "read weather.app ui://weather/view"]);

    const resultEvent: AgentEvent = { type: "tool-result", toolCallId: "t1", output: "sunny", isError: false };
    expect(apps.concerns([resultEvent])).toBe(true);
    const frame = {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "sunny" }] }] },
      tool_use_result: { content: [{ type: "text", text: "sunny" }], structuredContent: { temp: 21 } },
    } as unknown as SDKMessage;
    const after = await apps.expand([resultEvent], frame);
    expect(after.map((e) => e.type)).toEqual(["mcp-app-result", "tool-result"]);
    expect((after[0] as Extract<AgentEvent, { type: "mcp-app-result" }>).result).toEqual({
      content: [{ type: "text", text: "sunny" }],
      structuredContent: { temp: 21 },
      isError: false,
    });
    // Once handed over, that call is no longer tracked.
    expect(apps.concerns([resultEvent])).toBe(false);
  });

  it("hands the tool row over before any read: the view follows", async () => {
    const calls: string[] = [];
    const apps = makeAppTracker(() => fakeQuery(calls));
    const first = [call("mcp__weather_app__forecast")];
    expect(apps.immediate(first, none).map((e) => e.type)).toEqual(["tool-call"]);
    expect(calls).toEqual([]);
    expect((await apps.views(first)).map((e) => e.type)).toEqual(["mcp-app-view"]);
  });

  it("leaves plain and unknown tools alone", async () => {
    const calls: string[] = [];
    const apps = makeAppTracker(() => fakeQuery(calls));
    expect(apps.concerns([call("Bash")])).toBe(false);
    const out = await apps.expand([call("mcp__weather_app__plain")], none);
    expect(out.map((e) => e.type)).toEqual(["tool-call"]);
    expect(calls).toEqual(["status"]);
  });

  it("reads status again only for a tool the last read did not list", async () => {
    const calls: string[] = [];
    const apps = makeAppTracker(() => fakeQuery(calls));
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      await apps.expand([call("mcp__weather_app__plain", "a")], none);
      now += 60_000;
      await apps.expand([call("mcp__weather_app__plain", "b")], none);
      expect(calls).toEqual(["status"]);
      now += 60_000;
      await apps.expand([call("mcp__late_server__thing", "c")], none);
      expect(calls).toEqual(["status", "status"]);
    } finally {
      Date.now = realNow;
    }
  });

  it("never fails the turn when the read fails", async () => {
    const apps = makeAppTracker(() => ({
      mcpServerStatus: async () => status as never,
      readMcpResource: async () => {
        throw new Error("not connected");
      },
    }));
    const out = await apps.expand([call("mcp__weather_app__forecast")], none);
    expect(out.map((e) => e.type)).toEqual(["tool-call"]);
  });

  it("does nothing on a query without the methods (a replay)", async () => {
    const apps = makeAppTracker(() => ({}));
    const out = await apps.expand([call("mcp__weather_app__forecast")], none);
    expect(out.map((e) => e.type)).toEqual(["tool-call"]);
  });
});
