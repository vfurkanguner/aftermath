import { describe, expect, it } from "vite-plus/test";
import { withProjectMcp, withTurnMcp } from "./mcp-option.js";

describe("withProjectMcp (Settings › MCP servers)", () => {
  it("adds the project's managed servers over same-named shared ones; the turn's own still win", () => {
    const shared = { tracker: { type: "stdio" as const, command: "shared" }, other: { type: "stdio" as const, command: "o" } };
    const project = {
      tracker: { type: "stdio" as const, command: "node", args: ["s.js"], env: { TOKEN: "t" } },
      docs: { type: "http" as const, url: "https://d", headers: { Authorization: "Bearer x" } },
    };
    const merged = withProjectMcp(shared, project);
    expect({ ...merged }).toEqual({
      tracker: { type: "stdio", command: "node", args: ["s.js"], env: { TOKEN: "t" } },
      other: { type: "stdio", command: "o" },
      docs: { type: "http", url: "https://d", headers: { Authorization: "Bearer x" } },
    });
    const withTurn = withTurnMcp(merged, { tracker: { type: "stdio", command: "turn", args: [], env: {} } });
    expect(withTurn?.["tracker"]).toEqual({ type: "stdio", command: "turn", args: [], env: {} });
  });

  it("leaves the option as it is without managed servers", () => {
    expect(withProjectMcp(undefined, undefined)).toBeUndefined();
    expect(withProjectMcp(undefined, {})).toBeUndefined();
    const shared = { a: { type: "stdio" as const, command: "a" } };
    expect(withProjectMcp(shared, undefined)).toBe(shared);
  });
});
