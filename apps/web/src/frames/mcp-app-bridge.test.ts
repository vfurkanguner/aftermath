import { describe, expect, it } from "vite-plus/test";
import { type BridgeHost, BridgeError, makeBridge, safeLink, textOf } from "./mcp-app-bridge";

const flush = () => new Promise((r) => setTimeout(r, 0));

const setup = (over: Partial<BridgeHost> = {}) => {
  const posted: unknown[] = [];
  const calls: string[] = [];
  const host: BridgeHost = {
    context: () => ({
      theme: "dark",
      styles: { variables: {} },
      displayMode: "inline",
      availableDisplayModes: ["inline", "fullscreen"],
      containerDimensions: { width: 400, maxHeight: 600 },
      locale: "en",
      timeZone: "UTC",
      platform: "desktop",
      toolInfo: { id: "t1", tool: { name: "show", description: "", inputSchema: { type: "object" } } },
    }),
    interactive: true,
    callTool: async (name, args) => {
      calls.push(`call ${name} ${JSON.stringify(args)}`);
      return { content: [], structuredContent: { ok: true } };
    },
    readResource: async (uri) => ({ contents: [{ uri }] }),
    openLink: async (url) => void calls.push(`open ${url}`),
    message: async (text) => void calls.push(`message ${text}`),
    modelContext: async (text) => void calls.push(`context ${text}`),
    requestDisplayMode: (mode) => mode,
    sizeChanged: (w, h) => void calls.push(`size ${w} ${h}`),
    initialized: () => void calls.push("initialized"),
    ...over,
  };
  const bridge = makeBridge(host, (m) => posted.push(m));
  return { bridge, posted, calls };
};

describe("mcp app bridge", () => {
  it("answers ui/initialize with the protocol, capabilities and context", async () => {
    const { bridge, posted } = setup();
    bridge.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    await flush();
    const reply = posted[0] as { id: number; result: Record<string, unknown> };
    expect(reply.id).toBe(1);
    expect(reply.result["protocolVersion"]).toBe("2026-01-26");
    expect(reply.result["hostCapabilities"]).toMatchObject({ openLinks: {}, serverTools: {} });
    expect((reply.result["hostContext"] as { theme: string }).theme).toBe("dark");
  });

  it("calls initialized once, and passes size changes", () => {
    const { bridge, calls } = setup();
    bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 300, height: -1 } });
    expect(calls).toEqual(["initialized", "size 300 null"]);
    expect(bridge.isInitialized()).toBe(true);
  });

  it("routes tools/call, ui/message and links; refuses unsafe links and unknown methods", async () => {
    const { bridge, posted, calls } = setup();
    bridge.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "inc", arguments: { by: 1 } } });
    bridge.receive({ jsonrpc: "2.0", id: 3, method: "ui/message", params: { role: "user", content: { type: "text", text: "hi" } } });
    bridge.receive({ jsonrpc: "2.0", id: 4, method: "ui/open-link", params: { url: "javascript:alert(1)" } });
    bridge.receive({ jsonrpc: "2.0", id: 5, method: "ui/open-link", params: { url: "https://example.com/x" } });
    bridge.receive({ jsonrpc: "2.0", id: 6, method: "sampling/createMessage", params: {} });
    await flush();
    expect(calls).toEqual(['call inc {"by":1}', "message hi", "open https://example.com/x"]);
    const byId = new Map((posted as Array<{ id: number }>).map((p) => [p.id, p]));
    expect(byId.get(2)).toMatchObject({ result: { structuredContent: { ok: true } } });
    expect(byId.get(4)).toMatchObject({ error: { code: -32000, message: "Invalid URL" } });
    expect(byId.get(6)).toMatchObject({ error: { code: -32601 } });
  });

  it("refuses tools/call from a read-only view, and passes a host refusal through", async () => {
    const readOnly = setup({ interactive: false });
    readOnly.bridge.receive({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inc" } });
    const refused = setup({
      callTool: async () => {
        throw new BridgeError(-32000, "The call was not allowed.");
      },
    });
    refused.bridge.receive({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inc" } });
    await flush();
    expect(readOnly.posted[0]).toMatchObject({ error: { message: "This view is read-only." } });
    expect(refused.posted[0]).toMatchObject({ error: { message: "The call was not allowed." } });
  });

  it("ignores what is not JSON-RPC 2.0", () => {
    const { bridge, posted, calls } = setup();
    bridge.receive("hello");
    bridge.receive({ id: 1, method: "ui/initialize" });
    expect(posted).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("helpers", () => {
    expect(textOf([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\nb");
    expect(safeLink("http://x.test")).toBe("http://x.test/");
    expect(safeLink("file:///etc/passwd")).toBeNull();
  });
});
