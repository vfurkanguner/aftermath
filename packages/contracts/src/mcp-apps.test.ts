import { describe, expect, it } from "vite-plus/test";
import {
  appCallable,
  boundResult,
  cleanCsp,
  connectionOf,
  cspOrigin,
  MCP_APP_RESULT_MAX_BYTES,
  mcpAppCsp,
  normaliseMcpName,
  splitMcpToolName,
  uiOf,
} from "./mcp-apps.js";

describe("uiOf", () => {
  it("reads the nested resourceUri and visibility", () => {
    expect(uiOf({ ui: { resourceUri: "ui://w/app", visibility: ["app", "x"] } })).toEqual({
      resourceUri: "ui://w/app",
      visibility: ["app"],
    });
  });
  it("reads the deprecated flat key", () => {
    expect(uiOf({ "ui/resourceUri": "ui://w/app" })).toEqual({ resourceUri: "ui://w/app", visibility: null });
  });
  it("refuses a non-ui scheme and absent meta", () => {
    expect(uiOf({ ui: { resourceUri: "https://x" } })).toBeNull();
    expect(uiOf(undefined)).toBeNull();
  });
});

describe("appCallable", () => {
  it("defaults to callable and honours visibility", () => {
    expect(appCallable(undefined)).toBe(true);
    expect(appCallable({ ui: { resourceUri: "ui://a" } })).toBe(true);
    expect(appCallable({ ui: { visibility: ["model"] } })).toBe(false);
    expect(appCallable({ ui: { visibility: ["app"] } })).toBe(true);
  });
});

describe("names", () => {
  it("normalises and splits", () => {
    expect(normaliseMcpName("my.server x")).toBe("my_server_x");
    expect(splitMcpToolName("mcp__weather__get_forecast")).toEqual({ server: "weather", tool: "get_forecast" });
    expect(splitMcpToolName("Bash")).toBeNull();
  });
});

describe("CSP", () => {
  it("keeps only plain origins", () => {
    expect(cspOrigin("https://cdn.example.com")).toBe("https://cdn.example.com");
    expect(cspOrigin("https://*.example.com:8443/")).toBe("https://*.example.com:8443");
    expect(cspOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(cspOrigin("http://example.com")).toBeNull();
    expect(cspOrigin("https://a.com; script-src *")).toBeNull();
    expect(cspOrigin("'unsafe-eval'")).toBeNull();
    expect(cspOrigin("https://a.com/path")).toBeNull();
  });
  it("cleans a resource csp", () => {
    expect(cleanCsp({ connectDomains: ["https://api.x.com", "*"], resourceDomains: "no" })).toEqual({
      connectDomains: ["https://api.x.com"],
    });
    expect(cleanCsp(null)).toEqual({});
  });
  it("defaults to no network", () => {
    const csp = mcpAppCsp("http://127.0.0.1:1/frame/c/", {});
    expect(csp).toContain("sandbox allow-scripts allow-forms");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).not.toContain("https:");
  });
  it("adds declared origins", () => {
    const csp = mcpAppCsp("S", { connectDomains: ["https://api.x.com"], resourceDomains: ["https://cdn.x.com"] });
    expect(csp).toContain("connect-src https://api.x.com");
    expect(csp).toContain("script-src 'unsafe-inline' S https://cdn.x.com");
  });
});

describe("connectionOf", () => {
  it("reads stdio and http, refuses others", () => {
    expect(connectionOf({ command: "node", args: ["s.js", 1], env: { A: "b", N: 2 } })).toEqual({
      type: "stdio",
      command: "node",
      args: ["s.js"],
      env: { A: "b" },
    });
    expect(connectionOf({ type: "http", url: "https://x/mcp" })).toEqual({ type: "http", url: "https://x/mcp", headers: {} });
    expect(connectionOf({ type: "sdk", name: "x" })).toBeNull();
    expect(connectionOf({ type: "claudeai-proxy", url: "https://x", id: "1" })).toBeNull();
  });
});

describe("boundResult", () => {
  it("drops structuredContent past the bound", () => {
    const big = "x".repeat(MCP_APP_RESULT_MAX_BYTES);
    expect(boundResult({ content: [], structuredContent: { big } })).toEqual({ content: [] });
    expect(boundResult({ content: [{ type: "text", text: "a" }] })).toEqual({ content: [{ type: "text", text: "a" }] });
  });
});
