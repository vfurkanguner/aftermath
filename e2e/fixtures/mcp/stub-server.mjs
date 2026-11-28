// A minimal stdio MCP server for phase 10's shared-MCP tests (T13 Step 2's probe shape):
// newline-delimited JSON-RPC on stdin/stdout, one tool whose name is argv[2] (default "ping").
// It reads nothing, writes nothing and opens no socket. Run by the test's absolute `node`.
import { createInterface } from "node:readline";

const TOOL = process.argv[2] || "ping";
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) return; // a notification
  switch (req.method) {
    case "initialize":
      send({
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "aftermath-e2e-stub", version: "1.0.0" },
        },
      });
      return;
    case "tools/list":
      send({ id: req.id, result: { tools: [{ name: TOOL, description: "A stub tool", inputSchema: { type: "object", properties: {} } }] } });
      return;
    case "tools/call":
      send({ id: req.id, result: { content: [{ type: "text", text: "pong" }] } });
      return;
    case "ping":
      send({ id: req.id, result: {} });
      return;
    default:
      send({ id: req.id, error: { code: -32601, message: "method not found" } });
  }
});
