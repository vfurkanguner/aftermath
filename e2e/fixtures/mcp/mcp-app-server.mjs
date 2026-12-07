// A stdio MCP server with an MCP Apps view (SEP-1865), for the MCP Apps E2E and the server's proxy
// test. No dependencies: newline-delimited JSON-RPC 2.0 on stdin/stdout. Every tools/call is
// appended to `<cwd>/.mcp-app-log` ("<tool> <count>"), so a test can see what reached the server.
// The counter lives in `<cwd>/.mcp-app-count`, as a real server keeps its state outside one
// process: the agent's CLI and Aftermath's own client each start their own copy of a stdio server.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const VIEW_URI = "ui://counter/view";
const COUNT_FILE = join(process.cwd(), ".mcp-app-count");
const readCount = () => {
  try {
    return Number(readFileSync(COUNT_FILE, "utf8")) || 0;
  } catch {
    return 0;
  }
};
let count = readCount();

const log = (line) => {
  try {
    appendFileSync(join(process.cwd(), ".mcp-app-log"), `${line}\n`);
  } catch {
    // A read-only cwd: nothing logged.
  }
};

// The view: speaks the app side of the protocol to its parent, shows the tool input and result,
// and reports what its sandbox lets it reach.
const VIEW = `<!doctype html>
<html><head><meta charset="utf-8"><title>Counter view</title>
<style>body{font:14px sans-serif;margin:8px;color:var(--color-text-primary,#ddd)}#pad{height:200px}</style></head>
<body>
<h2 id="title">Counter</h2>
<p>Input: <span id="input">none</span></p>
<p>Count: <span id="count">?</span></p>
<p>Theme: <span id="theme">?</span></p>
<p>Sandbox: <span id="probe">?</span></p>
<button id="inc">Increment</button>
<button id="msg">Say hi</button>
<button id="ctx">Share context</button>
<button id="hidden">Call model-only</button>
<button id="full">Fullscreen</button>
<p id="status"></p>
<div id="pad"></div>
<script>
let next = 1;
const waiting = new Map();
const send = (msg) => window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
const request = (method, params) => new Promise((resolve, reject) => {
  const id = next++;
  waiting.set(id, { resolve, reject });
  send({ id, method, params });
});
const show = (id, text) => { document.getElementById(id).textContent = text; };
const countOf = (result) => result && result.structuredContent ? String(result.structuredContent.count) : "?";
window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || msg.jsonrpc !== "2.0") return;
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    const w = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (w) msg.error ? w.reject(msg.error) : w.resolve(msg.result);
    return;
  }
  if (msg.method === "ui/notifications/tool-input") show("input", JSON.stringify(msg.params.arguments));
  if (msg.method === "ui/notifications/tool-result") show("count", countOf(msg.params));
  if (msg.method === "ui/notifications/tool-cancelled") show("status", "cancelled");
  if (msg.method === "ui/notifications/host-context-changed" && msg.params.displayMode) show("status", "mode " + msg.params.displayMode);
  if (msg.method === "ui/resource-teardown") send({ id: msg.id, result: {} });
});
const probes = [];
try { void window.parent.document.title; probes.push("parent-open"); } catch { probes.push("parent-blocked"); }
try { localStorage.setItem("x", "1"); probes.push("storage-open"); } catch { probes.push("storage-blocked"); }
show("probe", probes.join(" "));
document.getElementById("inc").onclick = async () => {
  show("status", "calling");
  try {
    const result = await request("tools/call", { name: "increment", arguments: { by: 1 } });
    show("count", countOf(result));
    show("status", "called");
  } catch (e) {
    show("status", "refused: " + (e && e.message));
  }
};
document.getElementById("hidden").onclick = async () => {
  try {
    await request("tools/call", { name: "model_only", arguments: {} });
    show("status", "model-only ran");
  } catch (e) {
    show("status", "refused: " + (e && e.message));
  }
};
document.getElementById("msg").onclick = () =>
  request("ui/message", { role: "user", content: { type: "text", text: "Counter says hi" } }).then(() => show("status", "sent"), (e) => show("status", "refused: " + (e && e.message)));
document.getElementById("ctx").onclick = () =>
  request("ui/update-model-context", { content: [{ type: "text", text: "The counter shows " + document.getElementById("count").textContent }] }).then(() => show("status", "context kept"), (e) => show("status", "refused: " + (e && e.message)));
document.getElementById("full").onclick = () =>
  request("ui/request-display-mode", { mode: "fullscreen" }).then((r) => show("status", "mode " + r.mode));
request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "counter", version: "1" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } })
  .then((r) => {
    show("theme", r.hostContext && r.hostContext.theme);
    send({ method: "ui/notifications/initialized" });
    send({ method: "ui/notifications/size-changed", params: { width: 400, height: document.documentElement.scrollHeight } });
  });
</script>
</body></html>`;

const TOOLS = [
  {
    name: "show_counter",
    description: "Shows the counter",
    inputSchema: { type: "object", properties: { start: { type: "number" } } },
    _meta: { ui: { resourceUri: VIEW_URI } },
  },
  {
    name: "increment",
    description: "Adds to the counter (app only)",
    inputSchema: { type: "object", properties: { by: { type: "number" } } },
    _meta: { ui: { resourceUri: VIEW_URI, visibility: ["app"] } },
  },
  {
    name: "model_only",
    description: "Not for views",
    inputSchema: { type: "object" },
    _meta: { ui: { visibility: ["model"] } },
  },
];

const result = (text) => ({ content: [{ type: "text", text }], structuredContent: { count } });

const handle = (msg) => {
  switch (msg.method) {
    case "initialize":
      return { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "counter", version: "1" } };
    case "tools/list":
      return { tools: TOOLS };
    case "resources/list":
      return { resources: [{ uri: VIEW_URI, name: "Counter view", mimeType: "text/html;profile=mcp-app" }] };
    case "resources/read":
      if (msg.params?.uri !== VIEW_URI) throw new Error("no such resource");
      return { contents: [{ uri: VIEW_URI, mimeType: "text/html;profile=mcp-app", text: VIEW, _meta: { ui: { prefersBorder: true } } }] };
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (name !== "show_counter" && name !== "increment" && name !== "model_only") throw new Error("no such tool");
      count = readCount();
      if (name === "show_counter") count = Number(args.start ?? 0);
      else if (name === "increment") count += Number(args.by ?? 1);
      try {
        writeFileSync(COUNT_FILE, String(count));
      } catch {
        // A read-only cwd: the count stays in this process.
      }
      log(`${name} ${count}`);
      return result(`count is ${count}`);
    }
    case "ping":
      return {};
    default:
      throw Object.assign(new Error("method not found"), { code: -32601 });
  }
};

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // a notification
  let reply;
  try {
    reply = { jsonrpc: "2.0", id: msg.id, result: handle(msg) };
  } catch (e) {
    reply = { jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32000, message: e.message } };
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
});
process.stdin.on("end", () => process.exit(0));
